use anyhow::{Result, bail};
use turbo_frozenmap::FrozenMap;
use turbo_tasks::{ResolvedVc, Vc};
use turbopack_core::{
    chunk::{
        AsyncModuleInfo, ChunkableModule, ChunkingContext, EvaluatableAsset, MergeableModule,
        MergeableModules, MergeableModulesExposed,
    },
    ident::AssetIdent,
    module::{ExportBindings, Module, ModuleSideEffects},
    module_graph::ModuleGraph,
    reference::ModuleReferences,
    resolve::{ExportUsage, ModulePart},
    source_map::SourceMapGenerationOptions,
};

use crate::{
    AnalyzeEcmascriptModuleResult, EcmascriptAnalyzable, EcmascriptAnalyzableExt,
    EcmascriptModuleContent, EcmascriptModuleContentOptions, EcmascriptOptions, EnvVarInfo,
    MergedEcmascriptModule, SpecifiedModuleType,
    analyzer::imports::ExportRegistrationMode,
    chunk::{
        EcmascriptChunkItemContent, EcmascriptChunkPlaceable, EcmascriptExports,
        ecmascript_chunk_item,
    },
    code_gen::CodeGens,
    export::Liveness,
    references::{
        async_module::{AsyncModule, OptionAsyncModule},
        esm::{EsmExport, EsmExports, base::EsmAssetReferences, export::esm_export_bindings},
    },
    runtime_functions::EcmascriptRuntimeCapabilities,
    side_effect_optimization::reference::EcmascriptModulePartReference,
};

/// A module derived from an original ecmascript module that contains all
/// the reexports from that module and also reexports the locals from
/// [`EcmascriptModuleLocalsModule`].
///
/// [`EcmascriptModuleLocalsModule`]: crate::side_effect_optimization::locals::module::EcmascriptModuleLocalsModule
#[turbo_tasks::value]
pub struct EcmascriptModuleFacadeModule {
    module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
}

#[turbo_tasks::value_impl]
impl EcmascriptModuleFacadeModule {
    #[turbo_tasks::function]
    pub fn new(module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>) -> Vc<Self> {
        EcmascriptModuleFacadeModule { module }.cell()
    }

    #[turbo_tasks::function]
    pub async fn async_module(&self) -> Result<Vc<AsyncModule>> {
        let (import_externals, has_top_level_await) =
            if let Some(async_module) = *self.module.get_async_module().await? {
                (
                    async_module.await?.import_externals,
                    async_module.await?.has_top_level_await,
                )
            } else {
                (false, false)
            };
        Ok(AsyncModule {
            has_top_level_await,
            import_externals,
        }
        .cell())
    }
}

impl EcmascriptModuleFacadeModule {
    pub async fn specific_references(
        &self,
    ) -> Result<(
        Vec<ResolvedVc<EcmascriptModulePartReference>>,
        Option<ResolvedVc<EsmAssetReferences>>,
    )> {
        let Some(module) = ResolvedVc::try_sidecast::<Box<dyn EcmascriptAnalyzable>>(self.module)
        else {
            bail!(
                "Expected EcmascriptModuleAsset for a EcmascriptModuleFacadeModule with \
                 ModulePart::Facade"
            );
        };
        let result = module.analyze().await?;

        // The locals module has to be *evaluated* for its side effects and ordering, which this
        // reference is what guarantees. `evaluation()` rather than `all()`: the latter would also
        // claim every export is used, widening the locals module's usage to `All` unconditionally
        // and defeating both export mangling and tree shaking of its unused exports.
        let mut part_references = vec![
            EcmascriptModulePartReference::new_part(
                *self.module,
                ModulePart::locals(),
                ExportUsage::evaluation(),
            )
            .to_resolved()
            .await?,
        ];
        // Then one reference per export that comes from the locals module, so the module graph
        // carries *which* names this facade needs from it. Without these the evaluation reference
        // would be the only facade -> locals edge, and it would have to claim `all()`.
        if let EcmascriptExports::EsmExports(esm_exports) = &*self.module.get_exports().await? {
            for (name, export) in &esm_exports.await?.exports {
                if matches!(export, EsmExport::LocalBinding(..)) {
                    part_references.push(
                        EcmascriptModulePartReference::new_part(
                            *self.module,
                            ModulePart::locals(),
                            ExportUsage::named(name.clone()),
                        )
                        .to_resolved()
                        .await?,
                    );
                }
            }
        }

        Ok((part_references, result.esm_reexport_references()))
    }
}

#[turbo_tasks::value_impl]
impl Module for EcmascriptModuleFacadeModule {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        Ok(self
            .module
            .ident()
            .owned()
            .await?
            .with_part(ModulePart::Facade)
            .into_vc())
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<turbopack_core::source::OptionSource> {
        Vc::cell(None)
    }

    #[turbo_tasks::function]
    async fn references(&self) -> Result<Vc<ModuleReferences>> {
        let (part_references, esm_references) = self.specific_references().await?;
        let mut references: Vec<_> = part_references
            .iter()
            .map(|r| ResolvedVc::upcast(*r))
            .collect();
        if let Some(esm_references) = esm_references {
            references.extend(esm_references.await?.iter().map(|r| ResolvedVc::upcast(*r)));
        }
        Ok(Vc::cell(references))
    }

    #[turbo_tasks::function]
    async fn is_self_async(self: Vc<Self>) -> Result<Vc<bool>> {
        let async_module = self.async_module();
        let references = self.references();
        let is_self_async = async_module
            .to_resolved()
            .await?
            .is_self_async(*references.to_resolved().await?)
            .to_resolved()
            .await?;
        Ok(*is_self_async)
    }

    /// See `esm_export_bindings`.
    #[turbo_tasks::function]
    async fn export_bindings(self: Vc<Self>) -> Result<Vc<ExportBindings>> {
        Ok(esm_export_bindings(self.get_exports()).await?.cell())
    }

    #[turbo_tasks::function]
    fn side_effects(&self) -> Vc<ModuleSideEffects> {
        ModuleSideEffects::ModuleEvaluationIsSideEffectFree.cell()
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptAnalyzable for EcmascriptModuleFacadeModule {
    #[turbo_tasks::function]
    fn analyze(&self) -> Result<Vc<AnalyzeEcmascriptModuleResult>> {
        bail!("EcmascriptModuleFacadeModule::analyze shouldn't be called");
    }

    #[turbo_tasks::function]
    fn env_var_info(self: Vc<Self>) -> Vc<EnvVarInfo> {
        EnvVarInfo::empty()
    }

    #[turbo_tasks::function]
    fn is_browser_module(&self) -> Vc<Option<bool>> {
        if let Some(analyzable) =
            ResolvedVc::try_sidecast::<Box<dyn EcmascriptAnalyzable>>(self.module)
        {
            analyzable.is_browser_module()
        } else {
            Vc::cell(None)
        }
    }

    #[turbo_tasks::function]
    fn module_content_without_analysis(&self) -> Result<Vc<EcmascriptModuleContent>> {
        bail!("EcmascriptModuleFacadeModule::module_content_without_analysis shouldn't be called");
    }

    #[turbo_tasks::function]
    async fn module_content_options(
        self: ResolvedVc<Self>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
        async_module_info: Option<ResolvedVc<AsyncModuleInfo>>,
    ) -> Result<Vc<EcmascriptModuleContentOptions>> {
        let (part_references, esm_references) = self.await?.specific_references().await?;

        Ok(EcmascriptModuleContentOptions {
            parsed: None,
            module: ResolvedVc::upcast(self),
            specified_module_type: SpecifiedModuleType::EcmaScript,
            chunking_context,
            references: self.references().to_resolved().await?,
            part_references,
            esm_references,
            code_generation: CodeGens::empty().to_resolved().await?,
            async_module: ResolvedVc::cell(Some(self.async_module().to_resolved().await?)),
            // The facade module cannot generate source maps, because the inserted references
            // contain spans from the original module, but the facade module itself doesn't have the
            // original module's swc_common::SourceMap in `parsed`.
            source_map_generation_options: SourceMapGenerationOptions::NONE,
            original_source_map: None,
            exports: self.get_exports().to_resolved().await?,
            // A synthetic facade only evaluates the locals part and forwards bindings from its
            // referenced modules, so compact registration can preserve its complete import order.
            export_registration_mode: Some(ExportRegistrationMode::Reexport),
            async_module_info,
        }
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkPlaceable for EcmascriptModuleFacadeModule {
    #[turbo_tasks::function]
    async fn runtime_capabilities(self: Vc<Self>) -> Result<Vc<EcmascriptRuntimeCapabilities>> {
        let mut caps = EcmascriptRuntimeCapabilities::empty();
        // TODO: pass export usage info into `runtime_capabilities` so unused dynamic star-export
        // edges can be dropped instead of conservatively expanding all exports.
        if let EcmascriptExports::EsmExports(esm_exports) = *self.get_exports().await?
            && !esm_exports.await?.star_exports.is_empty()
            && !esm_exports
                .expand_exports(
                    turbopack_core::module_graph::binding_usage_info::ModuleExportUsageInfo::all(),
                )
                .await?
                .dynamic_exports
                .is_empty()
        {
            caps.insert(EcmascriptRuntimeCapabilities::DYNAMIC_EXPORT);
        }
        Ok(caps.cell())
    }

    #[turbo_tasks::function]
    async fn get_exports(&self) -> Result<Vc<EcmascriptExports>> {
        let EcmascriptExports::EsmExports(esm_exports) = &*self.module.get_exports().await? else {
            bail!("EcmascriptModuleFacadeModule must only be used on modules with EsmExports");
        };
        let esm_exports = esm_exports.await?;
        let mut exports = Vec::with_capacity(esm_exports.exports.len());
        for (name, export) in &esm_exports.exports {
            let name = name.clone();
            match export {
                EsmExport::LocalBinding(binding) => {
                    exports.push((
                        name.clone(),
                        EsmExport::ImportedBinding(
                            ResolvedVc::upcast(
                                EcmascriptModulePartReference::new_part(
                                    *self.module,
                                    ModulePart::locals(),
                                    ExportUsage::named(name.clone()),
                                )
                                .to_resolved()
                                .await?,
                            ),
                            name,
                            binding.liveness == Liveness::Mutable,
                        ),
                    ));
                }
                EsmExport::ImportedNamespace(reference) => {
                    exports.push((name, EsmExport::ImportedNamespace(*reference)));
                }
                EsmExport::ImportedBinding(reference, imported_name, mutable) => {
                    exports.push((
                        name,
                        EsmExport::ImportedBinding(*reference, imported_name.clone(), *mutable),
                    ));
                }
                EsmExport::Error => {
                    exports.push((name, EsmExport::Error));
                }
            }
        }

        let exports = EsmExports {
            exports: FrozenMap::from_unique_sorted_box(exports.into_boxed_slice()),
            star_exports: esm_exports.star_exports.clone(),
            mangle_export_names: esm_exports.mangle_export_names,
        }
        .resolved_cell();
        Ok(EcmascriptExports::EsmExports(exports).cell())
    }

    #[turbo_tasks::function]
    async fn get_async_module(self: Vc<Self>) -> Result<Vc<OptionAsyncModule>> {
        Ok(Vc::cell(Some(self.async_module().to_resolved().await?)))
    }

    #[turbo_tasks::function]
    async fn chunk_item_content(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>> {
        let content = self.module_content(chunking_context, async_module_info);

        let async_module_options = self.get_async_module().module_options(async_module_info);

        Ok(EcmascriptChunkItemContent::new(
            content,
            chunking_context,
            async_module_options,
        ))
    }
}

#[turbo_tasks::value_impl]
impl ChunkableModule for EcmascriptModuleFacadeModule {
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
impl EvaluatableAsset for EcmascriptModuleFacadeModule {}

#[turbo_tasks::value_impl]
impl MergeableModule for EcmascriptModuleFacadeModule {
    #[turbo_tasks::function]
    async fn merge(
        self: Vc<Self>,
        modules: Vc<MergeableModulesExposed>,
        entry_points: Vc<MergeableModules>,
    ) -> Result<Vc<Box<dyn ChunkableModule>>> {
        Ok(Vc::upcast(
            *MergedEcmascriptModule::new(
                modules,
                entry_points,
                EcmascriptOptions::default().resolved_cell(),
            )
            .await?,
        ))
    }
}
