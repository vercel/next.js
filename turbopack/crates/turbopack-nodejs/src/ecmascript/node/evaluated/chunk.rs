use std::io::Write;

use anyhow::Result;
use indoc::writedoc;
use turbo_rcstr::rcstr;
use turbo_tasks::{ResolvedVc, TryJoinIterExt, ValueToString, Vc, turbobail};
use turbo_tasks_fs::{File, FileContent, FileSystemPath};
use turbopack_core::{
    asset::{Asset, AssetContent},
    chunk::{ChunkingContext, EvaluatableAssets, ModuleChunkItemIdExt},
    code_builder::{Code, CodeBuilder},
    ident::AssetIdent,
    module::Module,
    output::{OutputAsset, OutputAssets, OutputAssetsReference, OutputAssetsWithReferenced},
    source_map::{GenerateSourceMap, SourceMapAsset, SourceMapType},
};
use turbopack_ecmascript::{
    chunk::{ChunkMinification, EcmascriptChunkPlaceable},
    utils::StringifyJs,
};

use crate::NodeJsChunkingContext;

/// A Node.js chunk that instantiates the runtime entries of an evaluated chunk group.
#[turbo_tasks::value(shared)]
#[derive(ValueToString)]
#[value_to_string("Ecmascript Node Evaluate Chunk")]
pub(crate) struct EcmascriptBuildNodeEvaluatedChunk {
    chunking_context: ResolvedVc<NodeJsChunkingContext>,
    ident: ResolvedVc<AssetIdent>,
    other_chunks: ResolvedVc<OutputAssets>,
    evaluatable_assets: ResolvedVc<EvaluatableAssets>,
}

#[turbo_tasks::value_impl]
impl EcmascriptBuildNodeEvaluatedChunk {
    /// Creates a new [`Vc<EcmascriptBuildNodeEvaluatedChunk>`].
    #[turbo_tasks::function]
    pub fn new(
        chunking_context: ResolvedVc<NodeJsChunkingContext>,
        ident: ResolvedVc<AssetIdent>,
        other_chunks: ResolvedVc<OutputAssets>,
        evaluatable_assets: ResolvedVc<EvaluatableAssets>,
    ) -> Vc<Self> {
        EcmascriptBuildNodeEvaluatedChunk {
            chunking_context,
            ident,
            other_chunks,
            evaluatable_assets,
        }
        .cell()
    }

    #[turbo_tasks::function]
    async fn code(self: Vc<Self>) -> Result<Vc<Code>> {
        let this = self.await?;
        let emit_source_maps = this
            .chunking_context
            .emitted_source_map_type()
            .await?
            .is_some();

        let runtime_module_ids = this
            .evaluatable_assets
            .await?
            .iter()
            .map({
                let chunking_context = this.chunking_context;
                move |entry| async move {
                    if let Some(placeable) =
                        ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(*entry)
                    {
                        Ok(Some(
                            placeable
                                .chunk_item_id(Vc::upcast(*chunking_context))
                                .await?,
                        ))
                    } else {
                        Ok(None)
                    }
                }
            })
            .try_join()
            .await?
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();

        let output_root = this.chunking_context.output_root().await?;
        let chunk_path = self.path().await?;
        let Some(chunk_public_path) = output_root.get_path_to(&chunk_path) else {
            turbobail!("chunk path ({chunk_path}) is not in output root ({output_root})");
        };

        let mut code = CodeBuilder::new(
            *this.chunking_context.debug_ids_enabled().await?,
            *this
                .chunking_context
                .source_map_generation_options()
                .await?,
        );

        writedoc!(
            code,
            r#"
                {params}.forEach(function(id){{
                    globalThis.TURBOPACK_INSTANTIATE_RUNTIME_MODULE({chunk_path}, id)
                }});
            "#,
            params = StringifyJs(&runtime_module_ids),
            chunk_path = StringifyJs(chunk_public_path),
        )?;

        let minification =
            ChunkMinification::for_chunking_context(Vc::upcast(*this.chunking_context)).await?;
        let code = minification.finish_chunk(code.build(), emit_source_maps)?;

        Ok(code.cell())
    }

    #[turbo_tasks::function]
    async fn ident_for_path(&self) -> Result<Vc<AssetIdent>> {
        let mut ident = self
            .ident
            .owned()
            .await?
            .with_modifier(rcstr!("ecmascript node evaluate chunk"));

        let evaluatable_assets = self.evaluatable_assets.await?;
        ident.modifiers.extend(
            evaluatable_assets
                .iter()
                .map(|entry| entry.ident().to_string().owned())
                .try_join()
                .await?,
        );
        ident.modifiers.extend(
            self.other_chunks
                .await?
                .iter()
                .map(|chunk| chunk.path().to_string().owned())
                .try_join()
                .await?,
        );

        Ok(ident.into_vc())
    }

    #[turbo_tasks::function]
    async fn source_map(self: Vc<Self>) -> Result<Vc<SourceMapAsset>> {
        let this = self.await?;
        Ok(SourceMapAsset::new_fixed(
            self.path().owned().await?,
            this.chunking_context
                .emitted_source_map_type()
                .await?
                .unwrap_or_default(),
            Vc::upcast(self),
        ))
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for EcmascriptBuildNodeEvaluatedChunk {
    #[turbo_tasks::function]
    async fn references(self: Vc<Self>) -> Result<Vc<OutputAssetsWithReferenced>> {
        let this = self.await?;
        let mut references = Vec::new();

        let include_source_map = *this
            .chunking_context
            .reference_chunk_source_maps(Vc::upcast(self))
            .await?;

        if include_source_map {
            references.push(ResolvedVc::upcast(self.source_map().to_resolved().await?));
        }

        references.extend(this.other_chunks.await?.iter().copied());

        Ok(OutputAssetsWithReferenced::from_assets(Vc::cell(
            references,
        )))
    }
}

#[turbo_tasks::value_impl]
impl OutputAsset for EcmascriptBuildNodeEvaluatedChunk {
    #[turbo_tasks::function]
    async fn path(self: Vc<Self>) -> Result<Vc<FileSystemPath>> {
        let this = self.await?;
        let ident = self.ident_for_path();
        Ok(this.chunking_context.chunk_path(
            Some(Vc::upcast(self)),
            ident,
            Some(rcstr!("turbopack")),
            rcstr!(".js"),
        ))
    }
}

#[turbo_tasks::value_impl]
impl Asset for EcmascriptBuildNodeEvaluatedChunk {
    #[turbo_tasks::function]
    async fn content(self: Vc<Self>) -> Result<Vc<AssetContent>> {
        Ok(AssetContent::file(
            FileContent::Content(File::from(
                self.code()
                    .to_rope_with_magic_comments(
                        *self
                            .await?
                            .chunking_context
                            .emitted_source_map_type()
                            .await?,
                        || self.source_map(),
                    )
                    .await?,
            ))
            .cell(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl GenerateSourceMap for EcmascriptBuildNodeEvaluatedChunk {
    #[turbo_tasks::function]
    fn generate_source_map(self: Vc<Self>, ty: SourceMapType) -> Vc<FileContent> {
        self.code().generate_source_map(ty)
    }
}
