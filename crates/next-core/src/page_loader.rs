use std::{fmt::Write as _, io::Write as _};

use anyhow::{Result, bail};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, TryJoinIterExt, Vc};
use turbo_tasks_fs::{
    self, File, FileContent, FileSystemPath, FileSystemPathOption, rope::RopeBuilder,
};
use turbopack_browser::ecmascript::EcmascriptBrowserRuntimeChunk;
use turbopack_core::{
    asset::{Asset, AssetContent},
    chunk::{ChunkData, ChunkingContext, ChunksData},
    context::AssetContext,
    ident::AssetIdent,
    json::RcJsonRawValue,
    module::Module,
    output::{OutputAsset, OutputAssets, OutputAssetsReference, OutputAssetsWithReferenced},
    proxied_asset::ProxiedAsset,
    reference_type::ReferenceType,
    source::Source,
    virtual_source::VirtualSource,
};
use turbopack_ecmascript::{chunk::EcmascriptChunkData, utils::StringifyJs};

use crate::{
    embed_js::next_js_file_path, next_pages::PagesEntryKind, util::get_asset_path_from_pathname,
};

#[turbo_tasks::function]
pub async fn create_page_loader_entry_module(
    client_context: Vc<Box<dyn AssetContext>>,
    entry_asset: Vc<Box<dyn Source>>,
    pathname: RcStr,
) -> Result<Vc<Box<dyn Module>>> {
    let mut result = RopeBuilder::default();
    writeln!(result, "const PAGE_PATH = {};\n", StringifyJs(&pathname))?;

    let page_loader_path = next_js_file_path(rcstr!("entry/page-loader.ts"))
        .owned()
        .await?;
    let base_code = page_loader_path.read();
    if let FileContent::Content(base_file) = &*base_code.await? {
        result += base_file.content()
    } else {
        bail!("required file `entry/page-loader.ts` not found");
    }

    let file = File::from(result.build());

    let virtual_source = Vc::upcast(VirtualSource::new(
        page_loader_path,
        AssetContent::file(FileContent::Content(file).cell()),
    ));

    let module = client_context
        .process(entry_asset, PagesEntryKind::Page.reference_type())
        .module()
        .to_resolved()
        .await?;

    let module = client_context
        .process(
            virtual_source,
            ReferenceType::Internal(ResolvedVc::cell([(rcstr!("PAGE"), module)].into())),
        )
        .module();
    Ok(module)
}

#[turbo_tasks::value(shared)]
pub struct PageLoaderAsset {
    pub server_root: FileSystemPath,
    pub pathname: RcStr,
    pub rebase_prefix_path: ResolvedVc<FileSystemPathOption>,
    pub page_chunks: ResolvedVc<OutputAssets>,
    pub chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    pub use_fixed_path: bool,
    /// The page's chunk group bootstrap params, present when the chunk group has no evaluate
    /// chunk of its own (shared runtime). The page loader then bootstraps the page itself, so
    /// that these params don't have to be shipped to the client for every page up front.
    pub chunk_group_bootstrap_params: Option<RcJsonRawValue>,
    /// The `globalThis[...]` chunk-loading global the runtime drains.
    pub chunk_loading_global: RcStr,
}

#[turbo_tasks::value_impl]
impl PageLoaderAsset {
    #[turbo_tasks::function]
    pub fn new(
        server_root: FileSystemPath,
        pathname: RcStr,
        rebase_prefix_path: ResolvedVc<FileSystemPathOption>,
        page_chunks: ResolvedVc<OutputAssets>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
        use_fixed_path: bool,
        chunk_group_bootstrap_params: Option<RcJsonRawValue>,
        chunk_loading_global: RcStr,
    ) -> Vc<Self> {
        Self {
            server_root,
            pathname,
            rebase_prefix_path,
            page_chunks,
            chunking_context,
            use_fixed_path,
            chunk_group_bootstrap_params,
            chunk_loading_global,
        }
        .cell()
    }

    #[turbo_tasks::function]
    async fn chunks_data(
        &self,
        rebase_prefix_path: Vc<FileSystemPathOption>,
    ) -> Result<Vc<ChunksData>> {
        let mut chunks = self.page_chunks;

        // If we are provided a prefix path, we need to rewrite our chunk paths to
        // remove that prefix.
        if let Some(rebase_path) = &*rebase_prefix_path.await? {
            let root_path = rebase_path.root().owned().await?;
            let rebased = chunks
                .await?
                .iter()
                .map(|&chunk| {
                    let root_path = root_path.clone();

                    async move {
                        Vc::upcast::<Box<dyn OutputAsset>>(ProxiedAsset::new(
                            *chunk,
                            rebase_chunk_path(chunk, rebase_path, root_path).await?,
                        ))
                        .to_resolved()
                        .await
                    }
                })
                .try_join()
                .await?;
            chunks = ResolvedVc::cell(rebased);
        };

        Ok(ChunkData::from_assets(self.server_root.clone(), *chunks))
    }
}

async fn rebase_chunk_path(
    chunk: ResolvedVc<Box<dyn OutputAsset>>,
    rebase_path: &FileSystemPath,
    root_path: FileSystemPath,
) -> Result<FileSystemPath> {
    FileSystemPath::rebase(chunk.path().owned().await?, rebase_path.clone(), root_path)
        .owned()
        .await
}

impl PageLoaderAsset {
    async fn runtime_chunk_paths(&self) -> Result<Vec<String>> {
        let chunks = self.page_chunks.await?;
        let rebase_path = self.rebase_prefix_path.await?;
        let mut paths = Vec::new();
        for &chunk in chunks.iter() {
            if ResolvedVc::try_downcast_type::<EcmascriptBrowserRuntimeChunk>(chunk).is_some() {
                let path = if let Some(rebase_path) = &*rebase_path {
                    rebase_chunk_path(chunk, rebase_path, rebase_path.root().owned().await?).await?
                } else {
                    chunk.path().owned().await?
                };
                if let Some(path) = self.server_root.get_path_to(&path) {
                    paths.push(path.to_owned());
                }
            }
        }
        Ok(paths)
    }

    async fn ident_for_path(&self) -> Result<Vc<AssetIdent>> {
        let rebase_prefix_path = self.rebase_prefix_path.await?;
        let root = rebase_prefix_path.as_ref().unwrap_or(&self.server_root);
        Ok(AssetIdent::from_path(root.join(&format!(
            "static/chunks/pages{}",
            get_asset_path_from_pathname(&self.pathname, ".js")
        ))?)
        .with_modifier(rcstr!("page loader asset"))
        .into_vc())
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for PageLoaderAsset {
    #[turbo_tasks::function]
    async fn references(self: Vc<Self>) -> Result<Vc<OutputAssetsWithReferenced>> {
        Ok(OutputAssetsWithReferenced::from_assets(
            *self.await?.page_chunks,
        ))
    }
}

#[turbo_tasks::value_impl]
impl OutputAsset for PageLoaderAsset {
    #[turbo_tasks::function]
    async fn path(self: Vc<Self>) -> Result<Vc<FileSystemPath>> {
        let this = self.await?;
        let ident = this.ident_for_path().await?;
        if this.use_fixed_path {
            // In development mode, don't include a content hash and put the chunk at e.g.
            // `static/chunks/pages/page2.js`, so that the dev runtime can request it at a known
            // path.
            // https://github.com/vercel/next.js/blob/84873e00874e096e6c4951dcf070e8219ed414e5/packages/next/src/client/route-loader.ts#L256-L271
            Ok(ident.await?.path.clone().cell())
        } else {
            Ok(this
                .chunking_context
                .chunk_path(Some(Vc::upcast(self)), ident, None, rcstr!(".js")))
        }
    }
}

#[turbo_tasks::value_impl]
impl Asset for PageLoaderAsset {
    #[turbo_tasks::function]
    async fn content(self: Vc<Self>) -> Result<Vc<AssetContent>> {
        let this = &*self.await?;

        let chunks_data = self.chunks_data(*this.rebase_prefix_path).await?;
        let chunks_data = chunks_data.iter().try_join().await?;
        let chunks_data: Vec<_> = chunks_data
            .iter()
            .map(|chunk_data| EcmascriptChunkData::new(chunk_data))
            .collect();

        let mut content = format!(
            "__turbopack_load_page_chunks__({}, {:#}",
            StringifyJs(&this.pathname),
            StringifyJs(&chunks_data)
        );
        // The standalone runtime is already running when this stub executes and does not
        // register itself as a regular chunk. Identify it separately without changing load order.
        if !this.use_fixed_path {
            let runtime_chunk_paths = this.runtime_chunk_paths().await?;
            if !runtime_chunk_paths.is_empty() {
                write!(content, ", {}", StringifyJs(&runtime_chunk_paths))?;
            }
        }
        content.push_str(");\n");

        // Without an evaluate chunk, the page's entry is instantiated by pushing its bootstrap
        // params onto the runtime's queue. This has to come after the chunks above started
        // loading: the runtime only waits for the chunks listed in the params (including the
        // CSS), it doesn't load them.
        if let Some(params) = &this.chunk_group_bootstrap_params {
            let global = StringifyJs(&this.chunk_loading_global);
            content.push_str(&format!(
                "(globalThis[{global}] || (globalThis[{global}] = [])).push({});\n",
                params.get()
            ));
        }

        Ok(AssetContent::file(
            FileContent::Content(File::from(content)).cell(),
        ))
    }
}
