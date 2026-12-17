use std::io::Write;

use anyhow::Result;
use indoc::writedoc;
use turbo_tasks::{ResolvedVc, ValueToString, Vc, turbobail};
use turbo_tasks_fs::{File, FileContent, FileSystemPath};
use turbopack_core::{
    asset::{Asset, AssetContent},
    chunk::{ChunkGroupType, ChunkingContext, EvaluatableAssets, ModuleChunkItemIdExt},
    code_builder::{Code, CodeBuilder},
    module_graph::ModuleGraph,
    output::{
        OutputAsset, OutputAssets, OutputAssetsReference, OutputAssetsReferences,
        OutputAssetsWithReferenced,
    },
    source_map::{GenerateSourceMap, SourceMapAsset, SourceMapGenerationOptions, SourceMapType},
    version::VersionedContent,
};
use turbopack_ecmascript::{chunk::EcmascriptChunkPlaceable, utils::StringifyJs};

use super::{
    chunk_list_content::EcmascriptBuildNodeChunkListContent,
    runtime::EcmascriptBuildNodeRuntimeChunk,
};
use crate::NodeJsChunkingContext;

/// An Ecmascript chunk that loads a list of parallel chunks, then instantiates
/// runtime entries.
#[turbo_tasks::value(shared)]
#[derive(ValueToString)]
#[value_to_string("Ecmascript Build Node Entry Chunk")]
pub(crate) struct EcmascriptBuildNodeEntryChunk {
    path: FileSystemPath,
    other_chunks: ResolvedVc<OutputAssets>,
    evaluatable_assets: ResolvedVc<EvaluatableAssets>,
    exported_module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    referenced_output_assets: ResolvedVc<OutputAssets>,
    references: ResolvedVc<OutputAssetsReferences>,
    module_graph: ResolvedVc<ModuleGraph>,
    chunking_context: ResolvedVc<NodeJsChunkingContext>,
}

#[turbo_tasks::value_impl]
impl EcmascriptBuildNodeEntryChunk {
    /// Creates a new [`Vc<EcmascriptBuildNodeEntryChunk>`].
    #[turbo_tasks::function]
    pub fn new(
        path: FileSystemPath,
        other_chunks: ResolvedVc<OutputAssets>,
        evaluatable_assets: ResolvedVc<EvaluatableAssets>,
        exported_module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
        referenced_output_assets: ResolvedVc<OutputAssets>,
        references: ResolvedVc<OutputAssetsReferences>,
        module_graph: ResolvedVc<ModuleGraph>,
        chunking_context: ResolvedVc<NodeJsChunkingContext>,
    ) -> Vc<Self> {
        EcmascriptBuildNodeEntryChunk {
            path,
            other_chunks,
            evaluatable_assets,
            exported_module,
            referenced_output_assets,
            references,
            module_graph,
            chunking_context,
        }
        .cell()
    }

    #[turbo_tasks::function]
    async fn code(self: Vc<Self>) -> Result<Vc<Code>> {
        let this = self.await?;

        let output_root = this.chunking_context.output_root().owned().await?;
        let chunk_path = self.path().owned().await?;
        let chunk_directory = self.path().await?.parent();
        let runtime_path = self.runtime_chunk().path().owned().await?;
        let runtime_request =
            if let Some(path) = chunk_directory.get_relative_request_to(&runtime_path) {
                path
            } else {
                turbobail!(
                    "cannot find a relative path from the chunk ({chunk_path}) to the runtime \
                     chunk ({runtime_path})",
                );
            };
        let chunk_public_path = if let Some(path) = output_root.get_path_to(&chunk_path) {
            path
        } else {
            turbobail!("chunk path ({chunk_path}) is not in output root ({output_root})");
        };

        let mut code = CodeBuilder::new(false, SourceMapGenerationOptions::NONE);

        writedoc!(
            code,
            r#"
                var R=require({})({})
            "#,
            StringifyJs(&*runtime_request),
            StringifyJs(chunk_public_path),
        )?;

        let other_chunks = this.other_chunks.await?;
        for other_chunk in &*other_chunks {
            let other_chunk_path = &*other_chunk.path().await?;
            if let Some(other_chunk_public_path) = output_root.get_path_to(other_chunk_path) {
                writedoc!(
                    code,
                    // TODO(WEB-1112) This should call `require()` directly, perhaps as an argument
                    // to `loadChunk`.
                    r#"
                        R.c({})
                    "#,
                    StringifyJs(&other_chunk_public_path)
                )?;
            }
        }

        let evaluatable_assets = this.evaluatable_assets.await?;
        for evaluatable_asset in &*evaluatable_assets {
            if let Some(placeable) =
                ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(*evaluatable_asset)
            {
                let runtime_module_id = placeable
                    .chunk_item_id(Vc::upcast(*this.chunking_context))
                    .await?;

                writedoc!(
                    code,
                    r#"
                        R.m({})
                    "#,
                    StringifyJs(&runtime_module_id),
                )?;
            }
        }

        let runtime_module_id = this
            .exported_module
            .chunk_item_id(Vc::upcast(*this.chunking_context))
            .await?;

        writedoc!(
            code,
            r#"
                module.exports=R.m({}).exports
            "#,
            StringifyJs(&runtime_module_id),
        )?;

        Ok(Code::cell(code.build()))
    }

    #[turbo_tasks::function]
    async fn runtime_chunk(&self) -> Result<Vc<EcmascriptBuildNodeRuntimeChunk>> {
        // Only omit the machinery when this graph sees every chunk that shares the runtime. When
        // the runtime chunk is shared (per-page graphs, or contexts like the node execution
        // context that several independent per-transform graphs write to), a graph without async
        // modules would strip a helper that another graph's chunks call, and which variant lands
        // on disk depends on emission order.
        let include_async_module_runtime = *self.chunking_context.shared_runtime_chunk().await?
            || *self.module_graph.has_async_modules().await?;
        Ok(EcmascriptBuildNodeRuntimeChunk::new(
            *self.chunking_context,
            include_async_module_runtime,
            ChunkGroupType::Entry,
        ))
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
impl OutputAssetsReference for EcmascriptBuildNodeEntryChunk {
    #[turbo_tasks::function]
    async fn references(self: Vc<Self>) -> Result<Vc<OutputAssetsWithReferenced>> {
        let this = self.await?;
        let mut assets = vec![ResolvedVc::upcast(
            self.runtime_chunk().to_resolved().await?,
        )];

        if *this
            .chunking_context
            .reference_chunk_source_maps(Vc::upcast(self))
            .await?
        {
            assets.push(ResolvedVc::upcast(self.source_map().to_resolved().await?))
        }

        let other_chunks = this.other_chunks.await?;
        assets.extend(other_chunks.iter().copied());

        Ok(OutputAssetsWithReferenced {
            assets: ResolvedVc::cell(assets),
            referenced_assets: this.referenced_output_assets,
            references: this.references,
        }
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl OutputAsset for EcmascriptBuildNodeEntryChunk {
    #[turbo_tasks::function]
    fn path(&self) -> Vc<FileSystemPath> {
        self.path.clone().cell()
    }
}

#[turbo_tasks::value_impl]
impl Asset for EcmascriptBuildNodeEntryChunk {
    #[turbo_tasks::function]
    async fn content(self: Vc<Self>) -> Result<Vc<AssetContent>> {
        let code = self.code().await?;
        Ok(AssetContent::file(
            FileContent::Content(File::from(code.source_code().clone())).cell(),
        ))
    }

    #[turbo_tasks::function]
    fn versioned_content(self: Vc<Self>) -> Vc<Box<dyn VersionedContent>> {
        Vc::upcast(self.chunk_list_content())
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptBuildNodeEntryChunk {
    #[turbo_tasks::function]
    fn chunk_list_content(&self) -> Vc<EcmascriptBuildNodeChunkListContent> {
        EcmascriptBuildNodeChunkListContent::new(
            *self.chunking_context,
            *self.other_chunks,
            *self.referenced_output_assets,
            *self.references,
        )
    }
}

#[turbo_tasks::value_impl]
impl GenerateSourceMap for EcmascriptBuildNodeEntryChunk {
    #[turbo_tasks::function]
    fn generate_source_map(self: Vc<Self>, ty: SourceMapType) -> Vc<FileContent> {
        self.code().generate_source_map(ty)
    }
}
