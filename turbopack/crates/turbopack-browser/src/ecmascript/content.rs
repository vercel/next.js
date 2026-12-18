use std::io::Write;

use anyhow::Result;
use either::Either;
use turbo_rcstr::RcStr;
use turbo_tasks::{ResolvedVc, Vc, turbobail};
use turbo_tasks_fs::FileContent;
use turbopack_core::{
    asset::AssetContent,
    chunk::{ChunkingContext, ModuleId},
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
    utils::{PropertyAccessJs, StringifyJs},
};

use super::chunk::EcmascriptBrowserChunk;
use crate::{
    BrowserChunkingContext,
    chunking_context::{CURRENT_CHUNK_METHOD_DOCUMENT_CURRENT_SCRIPT_EXPR, CurrentChunkMethod},
};

/// Persisted: it only holds references (like the Node.js chunk content).
#[turbo_tasks::value]
pub struct EcmascriptBrowserChunkContent {
    pub(super) chunking_context: ResolvedVc<BrowserChunkingContext>,
    pub(super) chunk: ResolvedVc<EcmascriptBrowserChunk>,
    pub(super) content: ResolvedVc<EcmascriptChunkContent>,
    pub(super) source_map: ResolvedVc<SourceMapAsset>,
}

#[turbo_tasks::value_impl]
impl EcmascriptBrowserChunkContent {
    #[turbo_tasks::function]
    pub(crate) fn new(
        chunking_context: ResolvedVc<BrowserChunkingContext>,
        chunk: ResolvedVc<EcmascriptBrowserChunk>,
        content: ResolvedVc<EcmascriptChunkContent>,
        source_map: ResolvedVc<SourceMapAsset>,
    ) -> Result<Vc<Self>> {
        Ok(EcmascriptBrowserChunkContent {
            chunking_context,
            chunk,
            content,
            source_map,
        }
        .cell())
    }

    #[turbo_tasks::function]
    pub(crate) async fn code(self: Vc<Self>) -> Result<Vc<Code>> {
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
    async fn composition(self: Vc<Self>) -> Result<Vc<CodeComposition>> {
        let this = self.await?;
        // Lifetime hack to pull out the var into this scope
        let chunk_path;
        let script_or_path = match *this.chunking_context.current_chunk_method().await? {
            CurrentChunkMethod::StringLiteral => {
                let output_root = this.chunking_context.output_root().await?;
                let chunk_path_vc = this.chunk.path();
                chunk_path = chunk_path_vc.await?;
                let chunk_server_path = if let Some(path) = output_root.get_path_to(&chunk_path) {
                    path
                } else {
                    turbobail!("chunk path {chunk_path} is not in output root {output_root}");
                };
                Either::Left(StringifyJs(chunk_server_path))
            }
            CurrentChunkMethod::DocumentCurrentScript => {
                Either::Right(CURRENT_CHUNK_METHOD_DOCUMENT_CURRENT_SCRIPT_EXPR)
            }
        };
        let mut code = CodeCompositionBuilder::new(
            *this.chunking_context.debug_ids_enabled().await?,
            *this
                .chunking_context
                .source_map_generation_options()
                .await?,
        );

        let supports_arrow_functions = *this
            .chunking_context
            .environment()
            .runtime_versions()
            .supports_arrow_functions()
            .await?;
        let content = this.content.await?;
        let emit_source_maps = this
            .chunking_context
            .emitted_source_map_type()
            .await?
            .is_some();
        let minify = chunk_item_minify_options(Vc::upcast(*this.chunking_context))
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

        // When a chunk is executed, it will either register itself with the current
        // instance of the runtime, or it will push itself onto the list of pending
        // chunks (using the configured chunk loading global variable).
        //
        // When the runtime executes (see the `evaluate` module), it will pick up and
        // register all pending chunks, and replace the list of pending chunks
        // with itself so later chunks can register directly with it.
        //
        // The scaffolding is written in minified form, so it needs no minification pass of its
        // own when the factories are minified individually.
        let chunk_loading_global = this.chunking_context.chunk_loading_global().await?;
        let global = PropertyAccessJs("globalThis", &chunk_loading_global);
        write!(
            code,
            // `||=` would be better but we need to be es2020 compatible
            //`x || (x = default)` is better than `x = x || default` simply because we avoid _writing_ the property in the common case.
            "({global}||({global}=[])).push([{script_or_path}",
        )?;
        if !chunk_items.is_empty() {
            code += ",";
        }
        write_module_factories(
            &mut code,
            &chunk_items,
            strict_factory_mode,
            supports_arrow_functions,
        )?;
        code += "]);";
        if let Some((_, suffix)) = strict_chunk_wrapper {
            code += suffix;
        }

        Ok(code.build().cell())
    }

    #[turbo_tasks::function]
    pub(crate) async fn has_source_map(self: Vc<Self>) -> Result<Vc<bool>> {
        let emitted_ty = *self
            .await?
            .chunking_context
            .emitted_source_map_type()
            .await?;
        let code = self.code().await?;
        Ok(Vc::cell(code.should_emit_source_map(emitted_ty)?))
    }
}

#[turbo_tasks::value_impl]
impl VersionedContent for EcmascriptBrowserChunkContent {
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
impl EcmascriptHmrChunkContent for EcmascriptBrowserChunkContent {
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
impl MergeableVersionedContent for EcmascriptBrowserChunkContent {
    #[turbo_tasks::function]
    fn get_merger(&self) -> Vc<Box<dyn VersionedContentMerger>> {
        Vc::upcast(EcmascriptChunkContentMerger::new())
    }
}

#[turbo_tasks::value_impl]
impl GenerateSourceMap for EcmascriptBrowserChunkContent {
    #[turbo_tasks::function]
    async fn generate_source_map(self: Vc<Self>, ty: SourceMapType) -> Result<Vc<FileContent>> {
        self.composed_code().await?.generate_source_map(ty).await
    }

    #[turbo_tasks::function]
    async fn source_map_content(self: Vc<Self>, ty: SourceMapType) -> Result<Vc<AssetContent>> {
        self.composed_code().await?.source_map_content(ty).await
    }

    #[turbo_tasks::function]
    async fn by_section(
        self: Vc<Self>,
        section: RcStr,
        ty: SourceMapType,
    ) -> Result<Vc<FileContent>> {
        // Weirdly, the ContentSource will have already URL decoded the ModuleId, and we
        // can't reparse that via serde.
        if let Ok(id) = ModuleId::parse(&section) {
            let entries = self.entries().await?;
            for (entry_id, entry) in entries.iter() {
                if id == *entry_id {
                    let sm = entry.code.generate_source_map(ty);
                    return Ok(sm);
                }
            }
        }

        Ok(FileContent::NotFound.cell())
    }
}
