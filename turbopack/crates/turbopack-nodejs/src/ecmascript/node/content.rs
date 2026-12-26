use anyhow::Result;
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::FileContent;
use turbopack_core::{
    asset::AssetContent,
    chunk::ChunkingContext,
    code_builder::{Code, CodeComposition, CodeCompositionBuilder, ComposedCode},
    output::OutputAsset,
    source_map::{GenerateSourceMap, SourceMapAsset, SourceMapType},
    version::{MergeableVersionedContent, Version, VersionedContent, VersionedContentMerger},
};
use turbopack_ecmascript::{
    chunk::{
        EcmascriptChunkContent, EcmascriptChunkContentEntries, chunk_item_minify_options,
        strict_chunk_wrapper, strict_factory_mode, write_module_factories,
    },
    emit_options::EcmascriptEmitOptions,
    hmr::{
        EcmascriptHmrChunkContent, merger::EcmascriptChunkContentMerger,
        version::EcmascriptChunkVersion,
    },
};

use super::chunk::EcmascriptBuildNodeChunk;
use crate::NodeJsChunkingContext;

#[turbo_tasks::value]
pub(super) struct EcmascriptNodeChunkContent {
    pub(super) content: ResolvedVc<EcmascriptChunkContent>,
    pub(super) chunking_context: ResolvedVc<NodeJsChunkingContext>,
    pub(super) chunk: ResolvedVc<EcmascriptBuildNodeChunk>,
    pub(super) source_map: ResolvedVc<SourceMapAsset>,
}

#[turbo_tasks::value_impl]
impl EcmascriptNodeChunkContent {
    #[turbo_tasks::function]
    pub(crate) fn new(
        chunking_context: ResolvedVc<NodeJsChunkingContext>,
        chunk: ResolvedVc<EcmascriptBuildNodeChunk>,
        content: ResolvedVc<EcmascriptChunkContent>,
        source_map: ResolvedVc<SourceMapAsset>,
    ) -> Vc<Self> {
        EcmascriptNodeChunkContent {
            content,
            chunking_context,
            chunk,
            source_map,
        }
        .cell()
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptNodeChunkContent {
    #[turbo_tasks::function]
    async fn code(self: Vc<Self>) -> Result<Vc<Code>> {
        Ok(self.composed_code().await?.code())
    }

    /// The chunk's code, built from its [`composition`](Self::composition).
    #[turbo_tasks::function]
    async fn composed_code(self: Vc<Self>) -> Result<Vc<ComposedCode>> {
        let composition = self.composition().to_resolved().await?;
        let code = composition.await?.build_code().await?;
        Ok(ComposedCode::new(code, Some(composition)).cell())
    }

    /// The chunk's structure: its scaffolding, and references to its chunk items' cells (see
    /// [`CodeComposition`]). Doesn't read the chunk items' bytes, so it isn't recomputed (and its
    /// persisted body isn't rewritten) when only those change.
    #[turbo_tasks::function]
    async fn composition(&self) -> Result<Vc<CodeComposition>> {
        let mut code = CodeCompositionBuilder::new(
            *self.chunking_context.debug_ids_enabled().await?,
            *self
                .chunking_context
                .source_map_generation_options()
                .await?,
        );
        let supports_arrow_functions = *self
            .chunking_context
            .environment()
            .runtime_versions()
            .supports_arrow_functions()
            .await?;
        let content = self.content.await?;
        let emit_source_maps = self
            .chunking_context
            .emitted_source_map_type()
            .await?
            .is_some();
        let minify = chunk_item_minify_options(Vc::upcast(*self.chunking_context))
            .await?
            .map(|options| *options);
        let chunk_items = content
            .chunk_item_code_module_ids_and_paths(minify, emit_source_maps)
            .await?;
        let strict_factory_mode = strict_factory_mode(&chunk_items, supports_arrow_functions);
        let strict_chunk_wrapper =
            strict_chunk_wrapper(strict_factory_mode, supports_arrow_functions);
        if let Some((prefix, _)) = strict_chunk_wrapper {
            code += prefix;
        }
        // The scaffolding is written in minified form, so it needs no minification pass of its
        // own when the factories are minified individually.
        code += "module.exports=[";
        write_module_factories(
            &mut code,
            &chunk_items,
            strict_factory_mode,
            supports_arrow_functions,
        )?;
        code += "];";
        if let Some((_, suffix)) = strict_chunk_wrapper {
            code += suffix;
        }

        Ok(code.build().cell())
    }
}

#[turbo_tasks::value_impl]
impl GenerateSourceMap for EcmascriptNodeChunkContent {
    #[turbo_tasks::function]
    async fn generate_source_map(self: Vc<Self>, ty: SourceMapType) -> Result<Vc<FileContent>> {
        self.composed_code().await?.generate_source_map(ty).await
    }

    #[turbo_tasks::function]
    async fn source_map_content(self: Vc<Self>, ty: SourceMapType) -> Result<Vc<AssetContent>> {
        self.composed_code().await?.source_map_content(ty).await
    }
}

#[turbo_tasks::value_impl]
impl VersionedContent for EcmascriptNodeChunkContent {
    #[turbo_tasks::function]
    async fn content(self: Vc<Self>) -> Result<Vc<AssetContent>> {
        let this = self.await?;
        self.composed_code()
            .await?
            .to_content_with_magic_comments(
                *this.chunking_context.emitted_source_map_type().await?,
                || *this.source_map,
            )
            .await
    }

    #[turbo_tasks::function]
    fn version(self: Vc<Self>) -> Vc<Box<dyn Version>> {
        Vc::upcast(self.ecmascript_chunk_version())
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptHmrChunkContent for EcmascriptNodeChunkContent {
    #[turbo_tasks::function]
    fn entries(&self) -> Vc<EcmascriptChunkContentEntries> {
        EcmascriptChunkContentEntries::new(*self.content)
    }

    #[turbo_tasks::function]
    async fn ecmascript_chunk_version(&self) -> Result<Vc<EcmascriptChunkVersion>> {
        let emit_options =
            EcmascriptEmitOptions::get_vc_or_default(Vc::upcast(*self.chunking_context)).await?;
        Ok(EcmascriptChunkVersion::new(
            self.chunking_context.output_root().owned().await?,
            self.chunk.path().owned().await?,
            *self.content,
            emit_options,
        ))
    }
}

#[turbo_tasks::value_impl]
impl MergeableVersionedContent for EcmascriptNodeChunkContent {
    #[turbo_tasks::function]
    fn get_merger(&self) -> Vc<Box<dyn VersionedContentMerger>> {
        Vc::upcast(EcmascriptChunkContentMerger::new())
    }
}
