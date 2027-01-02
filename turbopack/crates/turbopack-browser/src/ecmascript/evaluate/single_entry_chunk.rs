use std::io::Write;

use anyhow::{Context, Result};
use indoc::writedoc;
use turbo_tasks::{ResolvedVc, ValueToString, Vc};
use turbo_tasks_fs::{File, FileContent, FileSystemPath};
use turbopack_core::{
    asset::{Asset, AssetContent},
    chunk::{Chunk, ChunkingContext, EvaluatableAssets},
    code_builder::{Code, CodeBuilder},
    environment::ChunkLoading,
    module_graph::ModuleGraph,
    output::{
        OutputAsset, OutputAssets, OutputAssetsReference, OutputAssetsReferences,
        OutputAssetsWithReferenced,
    },
    source_map::{GenerateSourceMap, SourceMapAsset, SourceMapType},
};
use turbopack_ecmascript::{chunk::EcmascriptChunk, utils::StringifyJs};

use crate::{
    BrowserChunkingContext,
    ecmascript::{chunk::EcmascriptBrowserChunk, evaluate::chunk::EcmascriptBrowserEvaluateChunk},
};

/// A fixed-path browser entry that inlines synchronous ECMAScript chunks,
/// the Turbopack browser runtime, and the evaluation of the entry modules.
///
/// With a DOM loader, async chunks are separate assets loaded from the entry's origin.
#[turbo_tasks::value(shared)]
#[derive(ValueToString)]
#[value_to_string("Ecmascript Browser Single Entry Chunk")]
pub struct EcmascriptBrowserSingleEntryChunk {
    chunking_context: ResolvedVc<BrowserChunkingContext>,
    path: FileSystemPath,
    chunks: Vec<ResolvedVc<EcmascriptChunk>>,
    evaluatable_assets: ResolvedVc<EvaluatableAssets>,
    referenced_output_assets: ResolvedVc<OutputAssets>,
    references: ResolvedVc<OutputAssetsReferences>,
    module_graph: ResolvedVc<ModuleGraph>,
}

#[turbo_tasks::value_impl]
impl EcmascriptBrowserSingleEntryChunk {
    #[turbo_tasks::function]
    pub fn new(
        chunking_context: ResolvedVc<BrowserChunkingContext>,
        path: FileSystemPath,
        chunks: Vec<ResolvedVc<EcmascriptChunk>>,
        evaluatable_assets: ResolvedVc<EvaluatableAssets>,
        referenced_output_assets: ResolvedVc<OutputAssets>,
        references: ResolvedVc<OutputAssetsReferences>,
        module_graph: ResolvedVc<ModuleGraph>,
    ) -> Vc<Self> {
        EcmascriptBrowserSingleEntryChunk {
            chunking_context,
            path,
            chunks,
            evaluatable_assets,
            referenced_output_assets,
            references,
            module_graph,
        }
        .cell()
    }

    #[turbo_tasks::function]
    async fn code(self: Vc<Self>) -> Result<Vc<Code>> {
        let this = self.await?;

        let mut code = CodeBuilder::new(
            *this.chunking_context.debug_ids_enabled().await?,
            *this
                .chunking_context
                .source_map_generation_options()
                .await?,
        );

        let uses_dom_loader = *this.chunking_context.chunk_loading().await? == ChunkLoading::Dom;
        if uses_dom_loader {
            let output_root = this.chunking_context.output_root().owned().await?;
            let relative_path = this
                .path
                .parent()
                .get_relative_path_to(&output_root)
                .context("browser entry and chunk output must use the same file system")?;
            let relative_base = format!("{relative_path}/");
            // Scope the chunk base to this runtime, and read the browser's own currentScript
            // getter rather than allowing a named element to stand in for the running script.
            writedoc!(
                code,
                r#"
                    ;(function() {{
                        const script = Object.getOwnPropertyDescriptor(Document.prototype, "currentScript")?.get?.call(document);
                        if (!(script instanceof HTMLScriptElement) || !script.src) {{
                            throw new Error("Cannot determine the Turbopack chunk base without a current script URL");
                        }}
                        var TURBOPACK_CHUNK_BASE_PATH = new URL({}, script.src).href;
                "#,
                StringifyJs(&relative_base)
            )?;
        }

        for &chunk in &this.chunks {
            let module_chunk = EcmascriptBrowserChunk::new(*this.chunking_context, *chunk);
            code.push_code(&*module_chunk.own_content().code().await?)?;
            // Keep independently generated chunks from parsing as one call expression.
            code += ";\n";
        }

        let first_chunk = this
            .chunks
            .first()
            .context("browser entry needs an ECMAScript chunk")?;
        let evaluate_chunk = EcmascriptBrowserEvaluateChunk::new(
            *this.chunking_context,
            first_chunk.ident(),
            OutputAssets::empty(),
            *this.evaluatable_assets,
            *this.module_graph,
        );
        code.push_code(&*evaluate_chunk.code().await?)?;

        // Append the shared runtime chunk; without `shared_runtime` it's already inlined above.
        if *this.chunking_context.shared_runtime().await? {
            let runtime_chunk = this
                .chunking_context
                .generate_runtime_chunk(*this.module_graph)
                .await?;
            code.push_code(&*runtime_chunk.code().await?)?;
        }

        if uses_dom_loader {
            code += "\n})();\n";
        }

        Ok(Code::cell(code.build()))
    }

    #[turbo_tasks::function]
    async fn source_map(self: Vc<Self>) -> Result<Vc<SourceMapAsset>> {
        let this = self.await?;
        Ok(SourceMapAsset::new_fixed(
            this.path.clone(),
            this.chunking_context
                .emitted_source_map_type()
                .await?
                .unwrap_or_default(),
            Vc::upcast(self),
        ))
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for EcmascriptBrowserSingleEntryChunk {
    #[turbo_tasks::function]
    async fn references(self: Vc<Self>) -> Result<Vc<OutputAssetsWithReferenced>> {
        let this = self.await?;
        let mut assets = Vec::new();

        if *this
            .chunking_context
            .reference_chunk_source_maps(Vc::upcast(self))
            .await?
        {
            assets.push(ResolvedVc::upcast(self.source_map().to_resolved().await?));
        }

        Ok(OutputAssetsWithReferenced {
            assets: ResolvedVc::cell(assets),
            referenced_assets: this.referenced_output_assets,
            references: this.references,
        }
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl OutputAsset for EcmascriptBrowserSingleEntryChunk {
    #[turbo_tasks::function]
    fn path(&self) -> Vc<FileSystemPath> {
        self.path.clone().cell()
    }
}

#[turbo_tasks::value_impl]
impl Asset for EcmascriptBrowserSingleEntryChunk {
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
impl GenerateSourceMap for EcmascriptBrowserSingleEntryChunk {
    #[turbo_tasks::function]
    fn generate_source_map(self: Vc<Self>, ty: SourceMapType) -> Vc<FileContent> {
        self.code().generate_source_map(ty)
    }
}
