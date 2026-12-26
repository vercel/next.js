use anyhow::{Context, Result};
use turbo_tasks::{FxIndexSet, ResolvedVc, TryJoinIterExt, Vc};
use turbopack_core::{
    chunk::{
        AsyncModuleInfo, ChunkableModule, ChunkingContext, MergeableModuleExposure,
        MergeableModules, MergeableModulesExposed,
    },
    ident::AssetIdent,
    module::{Module, ModuleSideEffects},
    module_graph::ModuleGraph,
    output::{OutputAssets, OutputAssetsReferences, OutputAssetsWithReferenced},
    reference::ModuleReferences,
};

use crate::{
    EcmascriptAnalyzable, EcmascriptModuleContent, EcmascriptOptions,
    chunk::{
        EcmascriptChunkItemContent, EcmascriptChunkPlaceable, EcmascriptExports,
        ecmascript_chunk_item,
    },
};

#[turbo_tasks::value(shared)]
pub(crate) struct MergedEcmascriptModule {
    modules: Vec<(
        ResolvedVc<Box<dyn EcmascriptAnalyzable>>,
        MergeableModuleExposure,
    )>,
    entry_points: Vec<ResolvedVc<Box<dyn EcmascriptAnalyzable>>>,
    options: ResolvedVc<EcmascriptOptions>,
}

impl MergedEcmascriptModule {
    pub async fn new(
        modules: Vc<MergeableModulesExposed>,
        entry_points: Vc<MergeableModules>,
        options: ResolvedVc<EcmascriptOptions>,
    ) -> Result<ResolvedVc<Self>> {
        Ok(MergedEcmascriptModule {
            modules: modules
                .await?
                .iter()
                .map(|(m, exposed)| {
                    Ok((
                        ResolvedVc::try_sidecast::<Box<dyn EcmascriptAnalyzable>>(*m)
                            .context("expected EcmascriptAnalyzable")?,
                        *exposed,
                    ))
                })
                .collect::<Result<Vec<_>>>()?,
            entry_points: entry_points
                .await?
                .iter()
                .map(|m| {
                    ResolvedVc::try_sidecast::<Box<dyn EcmascriptAnalyzable>>(*m)
                        .context("expected EcmascriptAnalyzable")
                })
                .collect::<Result<Vec<_>>>()?,
            options,
        }
        .resolved_cell())
    }
}

#[turbo_tasks::value_impl]
impl Module for MergedEcmascriptModule {
    #[turbo_tasks::function]
    fn ident(&self) -> Vc<AssetIdent> {
        // This purposely reuses the module's ident as it has replaced the original module, thus
        // there can never be a collision.
        self.entry_points.first().unwrap().ident()
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<turbopack_core::source::OptionSource> {
        Vc::cell(None)
    }

    #[turbo_tasks::function]
    fn references(self: Vc<Self>) -> Result<Vc<ModuleReferences>> {
        panic!("references() should not be called");
    }

    #[turbo_tasks::function]
    fn is_self_async(&self) -> Result<Vc<bool>> {
        panic!("is_self_async() should not be called");
    }
    #[turbo_tasks::function]
    fn side_effects(&self) -> Vc<ModuleSideEffects> {
        // If needed this could be computed by merging the effects from all the merged modules
        panic!("side_effects() should not be called");
    }
}

#[turbo_tasks::value_impl]
impl ChunkableModule for MergedEcmascriptModule {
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
impl EcmascriptChunkPlaceable for MergedEcmascriptModule {
    #[turbo_tasks::function]
    async fn runtime_capabilities(
        &self,
    ) -> Result<Vc<crate::runtime_functions::EcmascriptRuntimeCapabilities>> {
        let mut caps = crate::runtime_functions::EcmascriptRuntimeCapabilities::empty();
        for (m, _) in &self.modules {
            if let Some(placeable) =
                ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(*m)
            {
                caps |= *placeable.runtime_capabilities().await?;
            } else {
                let analysis = m.analyze().await?;
                caps |= crate::analyze_runtime_capabilities(&analysis).await?;
            }
        }
        Ok(caps.cell())
    }

    #[turbo_tasks::function]
    fn get_exports(&self) -> Vc<EcmascriptExports> {
        panic!("get_exports() should not be called on merged modules")
    }

    #[turbo_tasks::function]
    async fn chunk_item_content(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>> {
        let module = self.await?;
        let modules = &module.modules;
        let entry_points = &module.entry_points;
        let options = modules
            .iter()
            .map(|(m, _)| m.module_content_options(chunking_context, async_module_info))
            .collect::<Vec<_>>();

        let content = EcmascriptModuleContent::new_merged(
            modules.clone(),
            options,
            ResolvedVc::deref_vec(entry_points.clone()),
        );

        // Currently, merged modules never include async modules.
        let async_module_options = Vc::cell(None);

        Ok(EcmascriptChunkItemContent::new(
            content,
            chunking_context,
            async_module_options,
        ))
    }

    #[turbo_tasks::function]
    async fn chunk_item_output_assets(
        &self,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        module_graph: Vc<ModuleGraph>,
    ) -> Result<Vc<OutputAssetsWithReferenced>> {
        let outputs = self
            .modules
            .iter()
            .map(async |(module, _)| {
                let module = ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(*module)
                    .context("expected EcmascriptChunkPlaceable")?;
                let out = module
                    .chunk_item_output_assets(chunking_context, module_graph)
                    .await?;
                Ok((
                    out.assets.await?,
                    out.referenced_assets.await?,
                    out.references.await?,
                ))
            })
            .try_join()
            .await?;
        let assets: FxIndexSet<_> = outputs
            .iter()
            .flat_map(|(a, _, _)| a.iter().copied())
            .collect();
        let referenced_assets: FxIndexSet<_> = outputs
            .iter()
            .flat_map(|(_, r, _)| r.iter().copied())
            .collect();
        let references: FxIndexSet<_> = outputs
            .iter()
            .flat_map(|(_, _, refs)| refs.iter().copied())
            .collect();
        if assets.is_empty() && referenced_assets.is_empty() && references.is_empty() {
            return Ok(OutputAssetsWithReferenced::empty());
        }
        Ok(OutputAssetsWithReferenced {
            assets: if assets.is_empty() {
                OutputAssets::empty_resolved()
            } else {
                ResolvedVc::cell(assets.into_iter().collect())
            },
            referenced_assets: if referenced_assets.is_empty() {
                OutputAssets::empty_resolved()
            } else {
                ResolvedVc::cell(referenced_assets.into_iter().collect())
            },
            references: if references.is_empty() {
                OutputAssetsReferences::empty_resolved()
            } else {
                ResolvedVc::cell(references.into_iter().collect())
            },
        }
        .cell())
    }
}
