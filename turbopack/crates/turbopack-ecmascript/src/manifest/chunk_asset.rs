use anyhow::Result;
use indoc::formatdoc;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, TryJoinIterExt, Vc};
use turbopack_core::{
    chunk::{
        AsyncModuleInfo, ChunkData, ChunkableModule, ChunkingContext, ChunkingContextExt,
        ChunksData, HmrChunkListSource, availability_info::AvailabilityInfo,
    },
    ident::AssetIdent,
    module::{Module, ModuleSideEffects},
    module_graph::{
        ModuleGraph, chunk_group_info::ChunkGroupKey, module_batch::ChunkableModuleOrBatch,
    },
    output::{OutputAssets, OutputAssetsWithReferenced},
};

use crate::{
    async_chunk::proxy::LazyCompilationProxyModule,
    chunk::{
        EcmascriptChunkItemContent, EcmascriptChunkPlaceable, EcmascriptExports,
        data::EcmascriptChunkData, ecmascript_chunk_item,
    },
    runtime_functions::TURBOPACK_EXPORT_VALUE,
    utils::StringifyJs,
};

/// The manifest module is deferred until requested by the manifest loader
/// item when the dynamic `import()` expression is reached.
///
/// Its responsibility is to generate a Promise that will resolve only after
/// all the necessary chunks needed by the dynamic import are loaded by the client.
///
/// Splitting the dynamic import into a quickly generate-able manifest loader
/// item and a slow-to-generate manifest chunk allows for faster incremental
/// compilation. The traversal won't be performed until the dynamic import is
/// actually reached, instead of eagerly as part of the chunk that the dynamic
/// import appears in.
#[turbo_tasks::value(shared)]
pub struct ManifestAsyncModule {
    pub inner: ResolvedVc<Box<dyn ChunkableModule>>,
    pub module_graph: ResolvedVc<ModuleGraph>,
    pub chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    pub availability_info: AvailabilityInfo,
}

#[turbo_tasks::value_impl]
impl ManifestAsyncModule {
    #[turbo_tasks::function]
    pub fn new(
        module: ResolvedVc<Box<dyn ChunkableModule>>,
        module_graph: ResolvedVc<ModuleGraph>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
        availability_info: AvailabilityInfo,
    ) -> Vc<Self> {
        Self::cell(ManifestAsyncModule {
            inner: module,
            module_graph,
            chunking_context,
            availability_info,
        })
    }

    #[turbo_tasks::function]
    pub(super) fn chunk_group(&self) -> Vc<OutputAssetsWithReferenced> {
        self.chunking_context.chunk_group_assets(
            self.inner.ident(),
            ChunkGroupKey::Async(ResolvedVc::upcast(self.inner)),
            *self.module_graph,
            self.availability_info,
        )
    }

    #[turbo_tasks::function]
    pub async fn manifest_chunk_group(
        self: ResolvedVc<Self>,
    ) -> Result<Vc<OutputAssetsWithReferenced>> {
        let this = self.await?;
        let inner_module = ResolvedVc::upcast(this.inner);
        let batches = this
            .module_graph
            .module_batches(this.chunking_context.batching_config())
            .await?;
        let module_or_batch = batches.get_entry(inner_module).await?;
        if let Some(chunkable_module_or_batch) =
            ChunkableModuleOrBatch::from_module_or_batch(module_or_batch)
            && this
                .availability_info
                .is_available(this.module_graph, chunkable_module_or_batch)
                .await?
        {
            return Ok(OutputAssetsWithReferenced {
                assets: ResolvedVc::cell(vec![]),
                referenced_assets: ResolvedVc::cell(vec![]),
                references: ResolvedVc::cell(vec![]),
            }
            .cell());
        }
        let chunk_item = self.as_chunk_item(*this.module_graph, *this.chunking_context);
        let chunk = this
            .chunking_context
            .standalone_chunk(chunk_item)
            .to_resolved()
            .await?;
        Ok(OutputAssetsWithReferenced {
            assets: ResolvedVc::cell(vec![chunk]),
            referenced_assets: ResolvedVc::cell(vec![]),
            references: ResolvedVc::cell(vec![]),
        }
        .cell())
    }

    /// Without a chunk list of its own, modules that are only reachable through this dynamic
    /// import never receive updates.
    #[turbo_tasks::function]
    async fn hmr_chunk_list(self: Vc<Self>) -> Result<Vc<OutputAssets>> {
        let this = self.await?;
        let ident = self.ident();
        // The same import can have different chunks depending on which modules its parent
        // already provides. Keep those chunk lists distinct without hashing their contents,
        // so their paths remain stable when chunks are added or removed during HMR.
        let ident = if let Some(availability_ident) = self.availability_ident().owned().await? {
            ident
                .owned()
                .await?
                .with_modifier(availability_ident)
                .into_vc()
        } else {
            ident
        };
        Ok(this.chunking_context.hmr_chunk_list(
            ident,
            *self.chunk_group().await?.assets,
            HmrChunkListSource::Dynamic,
        ))
    }

    /// Distinguishes the chunks and chunk lists of the same import with different availability.
    /// For a lazily compiled import it identifies the available modules rather than the available
    /// chunk groups: activating any import changes the module graph, which can change the
    /// identity of the parent's chunk groups, and the manifest chunk's name is referenced from the
    /// parent's chunks.
    #[turbo_tasks::function]
    async fn availability_ident(&self) -> Result<Vc<Option<RcStr>>> {
        Ok(Vc::cell(
            if ResolvedVc::try_downcast_type::<LazyCompilationProxyModule>(self.inner).is_some() {
                self.availability_info.modules_ident().await?
            } else {
                self.availability_info.ident().await?
            },
        ))
    }

    #[turbo_tasks::function]
    pub fn module_ident(&self) -> Vc<AssetIdent> {
        self.inner.ident()
    }

    /// The content ident of the manifest chunk item, which names the standalone manifest chunk.
    ///
    /// It is based on this module's own ident, not the inner module's: the chunk that holds the
    /// inner module is named after the inner module's ident, and the manifest must not share that
    /// file name even when there is no availability to tell them apart.
    #[turbo_tasks::function]
    pub async fn content_ident(self: Vc<Self>) -> Result<Vc<AssetIdent>> {
        let ident = self.ident();
        Ok(
            if let Some(availability_ident) = self.availability_ident().owned().await? {
                ident
                    .owned()
                    .await?
                    .with_modifier(availability_ident)
                    .into_vc()
            } else {
                ident
            },
        )
    }

    #[turbo_tasks::function]
    async fn chunks_data(self: Vc<Self>) -> Result<Vc<ChunksData>> {
        let this = self.await?;
        Ok(ChunkData::from_assets(
            this.chunking_context.output_root().owned().await?,
            self.chunk_group()
                .await?
                .assets
                .concatenate(self.hmr_chunk_list()),
        ))
    }
}

#[turbo_tasks::value_impl]
impl Module for ManifestAsyncModule {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        let ident = self
            .inner
            .ident()
            .owned()
            .await?
            .with_modifier(rcstr!("manifest chunk"));
        // Requesting the manifest chunk of a lazily compiled dynamic import is what activates it,
        // so the key has to survive into the file name, and the path is the only part of an ident
        // that appears there literally. It must not move to the proxy's own ident, which also
        // names chunks that ship with the entrypoint and would activate the import on page load.
        let Some(proxy) = ResolvedVc::try_downcast_type::<LazyCompilationProxyModule>(self.inner)
        else {
            return Ok(ident.into_vc());
        };
        Ok(ident
            .rename_as(&format!("*.{}.js", proxy.await?.key))
            .into_vc())
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<turbopack_core::source::OptionSource> {
        Vc::cell(None)
    }

    #[turbo_tasks::function]
    fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
        ModuleSideEffects::SideEffectFree.cell()
    }
}

#[turbo_tasks::value_impl]
impl ChunkableModule for ManifestAsyncModule {
    #[turbo_tasks::function]
    fn as_chunk_item(
        self: ResolvedVc<Self>,
        module_graph: ResolvedVc<ModuleGraph>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    ) -> Vc<Box<dyn turbopack_core::chunk::ChunkItem>> {
        ecmascript_chunk_item(ResolvedVc::upcast(self), module_graph, chunking_context)
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkPlaceable for ManifestAsyncModule {
    #[turbo_tasks::function]
    fn runtime_capabilities(&self) -> Vc<crate::runtime_functions::EcmascriptRuntimeCapabilities> {
        crate::runtime_functions::EcmascriptRuntimeCapabilities::LOAD_CHUNK.cell()
    }

    #[turbo_tasks::function]
    fn get_exports(&self) -> Vc<EcmascriptExports> {
        EcmascriptExports::Value.cell()
    }

    #[turbo_tasks::function]
    async fn chunk_item_content(
        self: Vc<Self>,
        _chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
        _async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>> {
        let chunks_data = self.chunks_data().await?;
        let chunks_data = chunks_data.iter().try_join().await?;
        let chunks_data: Vec<_> = chunks_data
            .iter()
            .map(|chunk_data| EcmascriptChunkData::new(chunk_data))
            .collect();

        let code = formatdoc! {
            r#"
                {TURBOPACK_EXPORT_VALUE}({:#});
            "#,
            StringifyJs(&chunks_data)
        };

        Ok(EcmascriptChunkItemContent {
            inner_code: code.into(),
            ..Default::default()
        }
        .cell())
    }

    #[turbo_tasks::function]
    fn chunk_item_content_ident(
        self: Vc<Self>,
        _chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
    ) -> Vc<AssetIdent> {
        self.content_ident()
    }

    #[turbo_tasks::function]
    async fn chunk_item_output_assets(
        self: Vc<Self>,
        _chunking_context: Vc<Box<dyn ChunkingContext>>,
        module_graph: Vc<ModuleGraph>,
    ) -> Result<Vc<OutputAssetsWithReferenced>> {
        // An unactivated proxy has no references, so the chunk list would name nothing
        if let Some(proxy) =
            ResolvedVc::try_downcast_type::<LazyCompilationProxyModule>(self.await?.inner)
            && !proxy.await?.is_active_in(module_graph).await?
        {
            return Ok(self.chunk_group());
        }
        Ok(self
            .chunk_group()
            .concatenate(OutputAssetsWithReferenced::from_assets(
                self.hmr_chunk_list(),
            )))
    }
}
