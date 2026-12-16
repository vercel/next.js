use anyhow::{Result, bail};
use turbo_frozenmap::FrozenMap;
use turbo_tasks::{ResolvedVc, Vc};
use turbopack_core::{
    chunk::{
        AsyncModuleInfo, ChunkableModule, ChunkingContext, MergeableModule, MergeableModules,
        MergeableModulesExposed,
    },
    ident::AssetIdent,
    module::{Module, ModuleSideEffects},
    module_graph::{
        ModuleGraph,
        split_modules::{
            OptionDeclarationGraph, SplitModuleParts, SplitPartitionSpec, SplittableModule,
        },
    },
    output::OutputAssetsWithReferenced,
    reference::ModuleReferences,
    resolve::ModulePart,
    source::OptionSource,
};

use crate::{
    AnalyzeEcmascriptModuleResult, EcmascriptAnalyzable, EcmascriptAnalyzableExt,
    EcmascriptModuleAsset, EcmascriptModuleContent, EcmascriptModuleContentOptions,
    EcmascriptParsable, EnvVarInfo, MergedEcmascriptModule,
    chunk::{
        EcmascriptChunkItemContent, EcmascriptChunkPlaceable, EcmascriptExports,
        ecmascript_chunk_item,
    },
    parse::ParseResult,
    references::{
        async_module::OptionAsyncModule,
        esm::{EsmExport, EsmExports},
    },
};

/// A module derived from an original ecmascript module that only contains the local declarations,
/// but excludes all reexports. These reexports are exposed from [`EcmascriptModuleFacadeModule`]
/// instead.
///
/// [`EcmascriptModuleFacadeModule`]: crate::side_effect_optimization::facade::module::EcmascriptModuleFacadeModule
#[turbo_tasks::value]
pub struct EcmascriptModuleLocalsModule {
    pub module: ResolvedVc<EcmascriptModuleAsset>,
}

#[turbo_tasks::value_impl]
impl EcmascriptModuleLocalsModule {
    #[turbo_tasks::function]
    pub fn new(module: ResolvedVc<EcmascriptModuleAsset>) -> Vc<Self> {
        EcmascriptModuleLocalsModule { module }.cell()
    }
}

#[turbo_tasks::value_impl]
impl Module for EcmascriptModuleLocalsModule {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        Ok(self
            .module
            .ident()
            .owned()
            .await?
            .with_part(ModulePart::locals())
            .into_vc())
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<OptionSource> {
        ResolvedVc::upcast::<Box<dyn Module>>(self.module).source()
    }

    #[turbo_tasks::function]
    fn references(&self) -> Result<Vc<ModuleReferences>> {
        let result = self.module.analyze();
        Ok(result.local_references())
    }

    #[turbo_tasks::function]
    async fn is_self_async(self: Vc<Self>) -> Result<Vc<bool>> {
        let analyze = self.await?.module.analyze().await?;
        if let Some(async_module) = *analyze.async_module.await? {
            let is_self_async = async_module.is_self_async(self.references());
            Ok(is_self_async)
        } else {
            Ok(Vc::cell(false))
        }
    }

    #[turbo_tasks::function]
    fn side_effects(&self) -> Vc<ModuleSideEffects> {
        self.module.side_effects()
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptParsable for EcmascriptModuleLocalsModule {
    #[turbo_tasks::function]
    fn failsafe_parse(&self) -> Vc<ParseResult> {
        self.module.failsafe_parse()
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptAnalyzable for EcmascriptModuleLocalsModule {
    #[turbo_tasks::function]
    fn analyze(&self) -> Vc<AnalyzeEcmascriptModuleResult> {
        self.module.analyze()
    }

    #[turbo_tasks::function]
    fn env_var_info(&self) -> Vc<EnvVarInfo> {
        self.module.env_var_info()
    }

    #[turbo_tasks::function]
    fn module_content_without_analysis(&self) -> Vc<EcmascriptModuleContent> {
        self.module.module_content_without_analysis()
    }

    #[turbo_tasks::function]
    async fn module_content_options(
        self: ResolvedVc<Self>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
        async_module_info: Option<ResolvedVc<AsyncModuleInfo>>,
    ) -> Result<Vc<EcmascriptModuleContentOptions>> {
        let exports = self.get_exports().to_resolved().await?;
        let original_module = self.await?.module;
        let parsed = original_module.await?.parse().await?.to_resolved().await?;

        let analyze = original_module.analyze();
        let analyze_result = analyze.await?;

        let module_type_result = original_module.determine_module_type().await?;
        let source_map_generation_options = original_module
            .await?
            .options
            .await?
            .source_map_generation_options;

        Ok(EcmascriptModuleContentOptions {
            parsed: Some(parsed),
            module: ResolvedVc::upcast(self),
            specified_module_type: module_type_result.module_type,
            chunking_context,
            references: analyze.local_references().to_resolved().await?,
            esm_references: analyze_result.esm_local_references,
            part_references: vec![],
            code_generation: analyze_result.code_generation,
            async_module: analyze_result.async_module,
            source_map_generation_options,
            original_source_map: analyze_result.source_map,
            exports,
            export_registration_mode: None,
            async_module_info,
            split_part: None,
        }
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkPlaceable for EcmascriptModuleLocalsModule {
    #[turbo_tasks::function]
    async fn get_exports(&self) -> Result<Vc<EcmascriptExports>> {
        let EcmascriptExports::EsmExports(exports) = *self.module.get_exports().await? else {
            bail!("EcmascriptModuleLocalsModule must only be used on modules with EsmExports");
        };
        let esm_exports = exports.await?;
        let mut exports = Vec::new();

        for (name, export) in &esm_exports.exports {
            match export {
                EsmExport::ImportedBinding(..) | EsmExport::ImportedNamespace(..) => {
                    // not included in locals module
                }
                EsmExport::LocalBinding(binding) => {
                    exports.push((name.clone(), EsmExport::LocalBinding(binding.clone())));
                }
                EsmExport::Error => {
                    exports.push((name.clone(), EsmExport::Error));
                }
            }
        }

        let exports = EsmExports {
            exports: FrozenMap::from_unique_sorted_box(exports.into_boxed_slice()),
            star_exports: vec![],
            mangle_export_names: esm_exports.mangle_export_names,
        }
        .resolved_cell();
        Ok(EcmascriptExports::EsmExports(exports).cell())
    }

    #[turbo_tasks::function]
    fn get_async_module(&self) -> Vc<OptionAsyncModule> {
        self.module.get_async_module()
    }

    #[turbo_tasks::function]
    async fn chunk_item_content(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>> {
        let analyze = self.await?.module.analyze().await?;
        let async_module_options = analyze.async_module.module_options(async_module_info);

        let content = self.module_content(chunking_context, async_module_info);

        Ok(EcmascriptChunkItemContent::new(
            content,
            chunking_context,
            async_module_options,
        ))
    }

    #[turbo_tasks::function]
    fn chunk_item_output_assets(
        &self,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        module_graph: Vc<ModuleGraph>,
    ) -> Vc<OutputAssetsWithReferenced> {
        self.module
            .chunk_item_output_assets(chunking_context, module_graph)
    }
}

#[turbo_tasks::value_impl]
impl ChunkableModule for EcmascriptModuleLocalsModule {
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
impl MergeableModule for EcmascriptModuleLocalsModule {
    /// The locals module contains the code of the original module, so it is mergeable exactly
    /// when the original module is (e.g. not when it contains a direct `eval`).
    #[turbo_tasks::function]
    fn is_mergeable(&self) -> Vc<bool> {
        self.module.is_mergeable()
    }

    #[turbo_tasks::function]
    async fn merge(
        &self,
        modules: Vc<MergeableModulesExposed>,
        entry_points: Vc<MergeableModules>,
    ) -> Result<Vc<Box<dyn ChunkableModule>>> {
        Ok(Vc::upcast(
            *MergedEcmascriptModule::new(modules, entry_points, self.module.await?.options).await?,
        ))
    }
}

#[turbo_tasks::value_impl]
impl SplittableModule for EcmascriptModuleLocalsModule {
    #[turbo_tasks::function]
    fn declaration_graph(&self) -> Vc<OptionDeclarationGraph> {
        crate::module_fragments::compute_ecmascript_declaration_graph(*self.module, true)
    }

    #[turbo_tasks::function]
    fn split_module(
        &self,
        partitions: Vec<SplitPartitionSpec>,
        create_all_facade: bool,
    ) -> Vc<SplitModuleParts> {
        crate::module_fragments::materialize_ecmascript_split_parts(
            *self.module,
            true,
            partitions,
            create_all_facade,
        )
    }
}
