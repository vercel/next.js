use anyhow::{Context, Result, bail};
use auto_hash_map::AutoSet;
use bincode::{Decode, Encode};
use rustc_hash::{FxHashMap, FxHashSet};
use swc_core::{
    common::{DUMMY_SP, GLOBALS, Span},
    ecma::{
        ast::*,
        visit::{VisitMut, VisitMutWith, noop_visit_mut_type},
    },
    quote,
};
use turbo_frozenmap::FrozenMap;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{NonLocalValue, ResolvedVc, Vc};
use turbopack_core::{
    chunk::{
        AsyncModuleInfo, ChunkableModule, ChunkingContext, EvaluatableAsset, MergeableModule,
        MergeableModules, MergeableModulesExposed,
    },
    ident::AssetIdent,
    module::{Module, ModuleSideEffects},
    module_graph::{
        ModuleGraph, RefData,
        split_modules::{SplitModuleParts, SplitPartOutput, SplitPartitionSpec},
    },
    reference::{ModuleReference, ModuleReferences},
    resolve::{ExportUsage, ModulePart},
    source_map::SourceMapGenerationOptions,
};

use crate::{
    AnalyzeEcmascriptModuleResult, EcmascriptAnalyzable, EcmascriptAnalyzableExt,
    EcmascriptModuleAsset, EcmascriptModuleContent, EcmascriptModuleContentOptions,
    EcmascriptParsable, EnvVarInfo, MergedEcmascriptModule, ScopeHoistingContext,
    SpecifiedModuleType,
    analyzer::imports::ExportRegistrationMode,
    chunk::{
        EcmascriptChunkItemContent, EcmascriptChunkPlaceable, EcmascriptExports,
        ecmascript_chunk_item,
    },
    code_gen::{CodeGeneration, CodeGenerationHoistedStmt, CodeGens},
    export::{Liveness, LocalBinding},
    module_fragments::declaration_graph::{
        DeclLocation, build_declaration_layout, extract_binding_at_location,
    },
    parse::ParseResult,
    references::{
        async_module::{OptionAsyncModule, OptionAsyncModuleOptions},
        esm::{
            EsmAssetReference, EsmExport, EsmExports,
            base::{EsmAssetReferences, ReferencedAsset, ReferencedAssetIdent},
        },
    },
    side_effect_optimization::reference::EcmascriptModulePartReference,
};

#[derive(Clone, Debug, PartialEq, Eq, Hash, NonLocalValue, Encode, Decode)]
pub struct SplitPartImportBinding {
    pub internal_export_name: RcStr,
    pub body_idx: u32,
    pub var_decl_idx: Option<u32>,
    pub binding_idx: u32,
    pub is_live: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, NonLocalValue, Encode, Decode)]
pub struct SplitPartImport {
    pub provider: ResolvedVc<EcmascriptModuleSplitPart>,
    pub references: Vec<ResolvedVc<EcmascriptModulePartReference>>,
    pub bindings: Vec<SplitPartImportBinding>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, NonLocalValue, Encode, Decode)]
pub struct SplitPartInternalExport {
    pub internal_export_name: RcStr,
    pub body_idx: u32,
    pub var_decl_idx: Option<u32>,
    pub binding_idx: u32,
    pub local_name: RcStr,
    pub liveness: Liveness,
}

/// A demand-driven split part of an [`EcmascriptModuleAsset`].
///
/// Reuses the original module's `ParseResult`, `AnalyzeEcmascriptModuleResult`, and
/// already-resolved `EsmAssetReference`s — zero re-parsing, zero re-analysis, zero re-resolution.
#[turbo_tasks::value]
#[derive(Clone, Debug, Hash)]
pub struct EcmascriptModuleSplitPart {
    pub full_module: ResolvedVc<EcmascriptModuleAsset>,
    pub locals_only: bool,
    pub part_key: RcStr,
    pub is_init: bool,
    /// Sorted `(body_idx, Option<sorted kept declarator indices>)`.
    pub kept_items: Vec<(u32, Option<Vec<u32>>)>,
    /// Public exports: `(exported_name, local_binding)`.
    pub public_exports: Vec<(RcStr, LocalBinding)>,
    /// Internal private exports exposed to consumer sibling parts.
    pub internal_exports: Vec<SplitPartInternalExport>,
    /// Subset of `full_module`'s `EsmAssetReference`s used by this part.
    pub external_esm_references: Vec<ResolvedVc<EsmAssetReference>>,
    /// Subset of `full_module`'s `ModuleReference`s used by this part.
    pub external_references: Vec<ResolvedVc<Box<dyn ModuleReference>>>,
    /// Cross-part imports from earlier sibling parts.
    pub part_imports: Vec<SplitPartImport>,
}

#[turbo_tasks::value_impl]
impl Module for EcmascriptModuleSplitPart {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        let mut ident = self.full_module.ident().owned().await?;
        if self.locals_only {
            ident = ident.with_part(ModulePart::locals());
        }
        Ok(ident.with_modifier(self.part_key.clone()).into_vc())
    }

    #[turbo_tasks::function]
    async fn source(&self) -> Result<Vc<turbopack_core::source::OptionSource>> {
        Ok(Vc::cell(Some(self.full_module.await?.source)))
    }

    #[turbo_tasks::function]
    fn is_self_async(&self) -> Vc<bool> {
        // Async / TLA modules are never split.
        Vc::cell(false)
    }

    #[turbo_tasks::function]
    fn references(&self) -> Vc<ModuleReferences> {
        let mut refs: Vec<ResolvedVc<Box<dyn ModuleReference>>> = Vec::new();
        for import in &self.part_imports {
            for r in &import.references {
                refs.push(ResolvedVc::upcast(*r));
            }
        }
        refs.extend(self.external_references.iter().copied());
        Vc::cell(refs)
    }

    #[turbo_tasks::function]
    fn side_effects(&self) -> Vc<ModuleSideEffects> {
        if self.is_init {
            // An `init` part is only created when the original module has impure top-level
            // statements or side-effectful external imports. Once any sibling part is used, this
            // `init` part MUST run even if the package declares `"sideEffects": false` (otherwise
            // a subsequent `compute_binding_usage_info` pass would prune `part -> init_part`).
            ModuleSideEffects::SideEffectful.cell()
        } else {
            ModuleSideEffects::SideEffectFree.cell()
        }
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptParsable for EcmascriptModuleSplitPart {
    #[turbo_tasks::function]
    fn failsafe_parse(&self) -> Vc<ParseResult> {
        self.full_module.failsafe_parse()
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptAnalyzable for EcmascriptModuleSplitPart {
    #[turbo_tasks::function]
    fn analyze(&self) -> Vc<AnalyzeEcmascriptModuleResult> {
        self.full_module.analyze()
    }

    #[turbo_tasks::function]
    fn env_var_info(&self) -> Vc<EnvVarInfo> {
        self.full_module.env_var_info()
    }

    #[turbo_tasks::function]
    fn module_content_without_analysis(&self) -> Vc<EcmascriptModuleContent> {
        self.full_module.module_content_without_analysis()
    }

    #[turbo_tasks::function]
    async fn module_content_options(
        self: ResolvedVc<Self>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
        async_module_info: Option<ResolvedVc<AsyncModuleInfo>>,
    ) -> Result<Vc<EcmascriptModuleContentOptions>> {
        let this = self.await?;
        let full_module = this.full_module;
        let parsed = full_module.failsafe_parse().to_resolved().await?;
        let analyze_result = full_module.analyze().await?;
        let module_type_result = full_module.determine_module_type().await?;
        let source_map_generation_options = full_module
            .await?
            .options
            .await?
            .source_map_generation_options;

        let part_references: Vec<ResolvedVc<EcmascriptModulePartReference>> = this
            .part_imports
            .iter()
            .flat_map(|imp| imp.references.iter().copied())
            .collect();

        Ok(EcmascriptModuleContentOptions {
            parsed: Some(parsed),
            module: ResolvedVc::upcast(self),
            specified_module_type: module_type_result.module_type,
            chunking_context,
            references: self.references().to_resolved().await?,
            part_references,
            esm_references: ResolvedVc::cell(this.external_esm_references.clone()),
            code_generation: analyze_result.code_generation,
            async_module: analyze_result.async_module,
            source_map_generation_options,
            original_source_map: analyze_result.source_map,
            exports: self.get_exports().to_resolved().await?,
            export_registration_mode: None,
            async_module_info,
            split_part: Some(self),
        }
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkPlaceable for EcmascriptModuleSplitPart {
    #[turbo_tasks::function]
    async fn get_exports(&self) -> Result<Vc<EcmascriptExports>> {
        let mangle_export_names = self.full_module.await?.options.await?.mangle_export_names;
        let mut exports =
            Vec::with_capacity(self.public_exports.len() + self.internal_exports.len());

        for (exported_name, local_binding) in &self.public_exports {
            exports.push((
                exported_name.clone(),
                EsmExport::LocalBinding(local_binding.clone()),
            ));
        }
        for internal in &self.internal_exports {
            exports.push((
                internal.internal_export_name.clone(),
                EsmExport::LocalBinding(LocalBinding {
                    name: internal.local_name.clone(),
                    liveness: internal.liveness,
                    maybe_uses_this: true,
                }),
            ));
        }

        let esm_exports = EsmExports {
            exports: FrozenMap::from(exports),
            star_exports: Vec::new(),
            mangle_export_names,
        }
        .resolved_cell();

        Ok(EcmascriptExports::EsmExports(esm_exports).cell())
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
        // Split modules are never async.
        let async_module_options = OptionAsyncModuleOptions::none();

        Ok(EcmascriptChunkItemContent::new(
            content,
            chunking_context,
            async_module_options,
        ))
    }
}

#[turbo_tasks::value_impl]
impl ChunkableModule for EcmascriptModuleSplitPart {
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
impl MergeableModule for EcmascriptModuleSplitPart {
    #[turbo_tasks::function]
    async fn is_mergeable(&self) -> Result<Vc<bool>> {
        // Direct eval modules are never split, so split parts are always mergeable ESM modules.
        Ok(Vc::cell(!self.full_module.analyze().await?.has_direct_eval))
    }

    #[turbo_tasks::function]
    async fn merge(
        &self,
        modules: Vc<MergeableModulesExposed>,
        entry_points: Vc<MergeableModules>,
    ) -> Result<Vc<Box<dyn ChunkableModule>>> {
        Ok(Vc::upcast(
            *MergedEcmascriptModule::new(modules, entry_points, self.full_module.await?.options)
                .await?,
        ))
    }
}

#[turbo_tasks::value_impl]
impl EvaluatableAsset for EcmascriptModuleSplitPart {}

/// Synthetic namespace re-export facade materialized when a split module has at least one
/// incoming `ExportUsage::All` / `PartialNamespaceObject` / `Passthrough` edge.
///
/// Re-exports every public export from its owning [`EcmascriptModuleSplitPart`] (and evaluates
/// the `init` part first if present), allowing escaping namespace consumers to keep working
/// without disabling splitting for routes that only import specific named exports.
#[turbo_tasks::value]
#[derive(Clone, Debug, Hash)]
pub struct EcmascriptModuleSplitAllFacade {
    pub full_module: ResolvedVc<EcmascriptModuleAsset>,
    pub locals_only: bool,
    pub init_reference: Option<ResolvedVc<EcmascriptModulePartReference>>,
    /// `(export_name, part_reference, liveness)` in deterministic export order.
    pub export_references: Vec<(RcStr, ResolvedVc<EcmascriptModulePartReference>, Liveness)>,
}

#[turbo_tasks::value_impl]
impl Module for EcmascriptModuleSplitAllFacade {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        let mut ident = self.full_module.ident().owned().await?;
        if self.locals_only {
            ident = ident.with_part(ModulePart::locals());
        }
        Ok(ident.with_modifier(rcstr!("fragment all")).into_vc())
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<turbopack_core::source::OptionSource> {
        Vc::cell(None)
    }

    #[turbo_tasks::function]
    fn is_self_async(&self) -> Vc<bool> {
        Vc::default()
    }

    #[turbo_tasks::function]
    fn references(&self) -> Vc<ModuleReferences> {
        let mut refs: Vec<ResolvedVc<Box<dyn ModuleReference>>> = Vec::with_capacity(
            self.export_references.len() + usize::from(self.init_reference.is_some()),
        );
        if let Some(init_ref) = self.init_reference {
            refs.push(ResolvedVc::upcast(init_ref));
        }
        for (_, part_ref, _) in &self.export_references {
            refs.push(ResolvedVc::upcast(*part_ref));
        }
        Vc::cell(refs)
    }

    #[turbo_tasks::function]
    fn side_effects(&self) -> Vc<ModuleSideEffects> {
        ModuleSideEffects::ModuleEvaluationIsSideEffectFree.cell()
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptAnalyzable for EcmascriptModuleSplitAllFacade {
    #[turbo_tasks::function]
    fn analyze(&self) -> Result<Vc<AnalyzeEcmascriptModuleResult>> {
        bail!("EcmascriptModuleSplitAllFacade::analyze shouldn't be called");
    }

    #[turbo_tasks::function]
    fn env_var_info(&self) -> Vc<EnvVarInfo> {
        EnvVarInfo::empty()
    }

    #[turbo_tasks::function]
    fn module_content_without_analysis(&self) -> Result<Vc<EcmascriptModuleContent>> {
        bail!(
            "EcmascriptModuleSplitAllFacade::module_content_without_analysis shouldn't be called"
        );
    }

    #[turbo_tasks::function]
    async fn module_content_options(
        self: ResolvedVc<Self>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
        async_module_info: Option<ResolvedVc<AsyncModuleInfo>>,
    ) -> Result<Vc<EcmascriptModuleContentOptions>> {
        let this = self.await?;
        let mut part_references = Vec::with_capacity(
            this.export_references.len() + usize::from(this.init_reference.is_some()),
        );
        if let Some(init_ref) = this.init_reference {
            part_references.push(init_ref);
        }
        for (_, part_ref, _) in &this.export_references {
            part_references.push(*part_ref);
        }

        Ok(EcmascriptModuleContentOptions {
            parsed: None,
            module: ResolvedVc::upcast(self),
            specified_module_type: SpecifiedModuleType::EcmaScript,
            chunking_context,
            references: self.references().to_resolved().await?,
            part_references,
            esm_references: EsmAssetReferences::empty().to_resolved().await?,
            code_generation: CodeGens::empty().to_resolved().await?,
            async_module: OptionAsyncModule::none().to_resolved().await?,
            source_map_generation_options: SourceMapGenerationOptions::NONE,
            original_source_map: None,
            exports: self.get_exports().to_resolved().await?,
            export_registration_mode: Some(ExportRegistrationMode::Reexport),
            async_module_info,
            split_part: None,
        }
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkPlaceable for EcmascriptModuleSplitAllFacade {
    #[turbo_tasks::function]
    async fn get_exports(&self) -> Result<Vc<EcmascriptExports>> {
        let mangle_export_names = self.full_module.await?.options.await?.mangle_export_names;
        let exports: Vec<(RcStr, EsmExport)> = self
            .export_references
            .iter()
            .map(|(name, part_ref, liveness)| {
                (
                    name.clone(),
                    EsmExport::ImportedBinding(
                        ResolvedVc::upcast(*part_ref),
                        name.clone(),
                        *liveness == Liveness::Mutable,
                    ),
                )
            })
            .collect();

        let esm_exports = EsmExports {
            exports: FrozenMap::from(exports),
            star_exports: Vec::new(),
            mangle_export_names,
        }
        .resolved_cell();

        Ok(EcmascriptExports::EsmExports(esm_exports).cell())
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
        let async_module_options = OptionAsyncModuleOptions::none();

        Ok(EcmascriptChunkItemContent::new(
            content,
            chunking_context,
            async_module_options,
        ))
    }
}

#[turbo_tasks::value_impl]
impl ChunkableModule for EcmascriptModuleSplitAllFacade {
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
impl MergeableModule for EcmascriptModuleSplitAllFacade {
    #[turbo_tasks::function]
    async fn merge(
        &self,
        modules: Vc<MergeableModulesExposed>,
        entry_points: Vc<MergeableModules>,
    ) -> Result<Vc<Box<dyn ChunkableModule>>> {
        Ok(Vc::upcast(
            *MergedEcmascriptModule::new(modules, entry_points, self.full_module.await?.options)
                .await?,
        ))
    }
}

#[turbo_tasks::value_impl]
impl EvaluatableAsset for EcmascriptModuleSplitAllFacade {}

/// Materialize the requested partitions of `full_module` into [`EcmascriptModuleSplitPart`]s.
#[turbo_tasks::function]
pub(crate) async fn materialize_ecmascript_split_parts(
    full_module: ResolvedVc<EcmascriptModuleAsset>,
    locals_only: bool,
    partitions: Vec<SplitPartitionSpec>,
    create_all_facade: bool,
) -> Result<Vc<SplitModuleParts>> {
    let parsed = full_module.failsafe_parse().await?;
    let ParseResult::Ok {
        program: Program::Module(ast_module),
        comments,
        eval_context,
        globals,
        ..
    } = &*parsed
    else {
        bail!("cannot split unparsed module");
    };

    let layout = GLOBALS
        .set(globals, || {
            build_declaration_layout(ast_module, comments, eval_context, locals_only)
        })
        .context("module layout unavailable during split materialization")?;

    let EcmascriptExports::EsmExports(orig_esm_exports) = *full_module.get_exports().await? else {
        bail!("cannot split non-ESM module");
    };
    let orig_esm_exports = orig_esm_exports.await?;

    // Collect all public export names so internal export names never collide.
    let all_public_names: FxHashSet<&str> = orig_esm_exports
        .exports
        .keys()
        .map(|k| k.as_str())
        .collect();

    // Assign deterministic internal export names for `(decl_idx, binding_idx)`.
    let make_internal_name = |decl_idx: u32, binding_idx: u32| -> RcStr {
        let mut name = if binding_idx == 0 {
            format!("$local${decl_idx}")
        } else {
            format!("$local${decl_idx}_{binding_idx}")
        };
        while all_public_names.contains(name.as_str()) {
            name.push('$');
        }
        RcStr::from(name)
    };

    let mut created_parts: Vec<ResolvedVc<EcmascriptModuleSplitPart>> =
        Vec::with_capacity(partitions.len());
    let mut outputs: Vec<SplitPartOutput> = Vec::with_capacity(partitions.len());
    let mut init_part: Option<ResolvedVc<EcmascriptModuleSplitPart>> = None;
    let mut all_facade_exports: Vec<(RcStr, ResolvedVc<EcmascriptModuleSplitPart>, Liveness)> =
        Vec::new();

    for spec in partitions.iter() {
        // Group `spec.decls` into `kept_items: Vec<(body_idx, Option<Vec<decl_idx>>)>`.
        let mut body_items: FxHashMap<u32, Option<Vec<u32>>> = FxHashMap::default();
        for &d in &spec.decls {
            let unit = layout
                .units
                .get(d as usize)
                .with_context(|| format!("split declaration index {d} out of bounds"))?;
            match unit.location {
                DeclLocation::BodyItem(body_idx) => {
                    body_items.insert(body_idx, None);
                }
                DeclLocation::VarDeclarator { body_idx, decl_idx } => {
                    body_items
                        .entry(body_idx)
                        .or_insert_with(|| Some(Vec::new()))
                        .as_mut()
                        .context("BodyItem and VarDeclarator cannot share body_idx")?
                        .push(decl_idx);
                }
            }
        }
        let mut kept_items: Vec<(u32, Option<Vec<u32>>)> = body_items
            .into_iter()
            .map(|(b, ds)| {
                let ds = ds.map(|mut v| {
                    v.sort_unstable();
                    v.dedup();
                    v
                });
                (b, ds)
            })
            .collect();
        kept_items.sort_by_key(|(b, _)| *b);

        // Public exports for this partition.
        let mut public_exports = Vec::with_capacity(spec.public_exports.len());
        let mut used_exports: AutoSet<RcStr> = AutoSet::default();
        for export_name in &spec.public_exports {
            let Some(EsmExport::LocalBinding(local_binding)) =
                orig_esm_exports.exports.get(export_name)
            else {
                bail!("expected LocalBinding for split export {export_name}");
            };
            public_exports.push((export_name.clone(), local_binding.clone()));
            used_exports.insert(export_name.clone());
        }

        // Internal exports exposed by this partition to later consumer partitions.
        let mut internal_exports = Vec::new();
        for &decl_idx in &spec.internal_export_decls {
            let unit = layout.units.get(decl_idx as usize).with_context(|| {
                format!("internal export declaration index {decl_idx} out of bounds")
            })?;
            let (body_idx, var_decl_idx) = match unit.location {
                DeclLocation::BodyItem(b) => (b, None),
                DeclLocation::VarDeclarator { body_idx, decl_idx } => (body_idx, Some(decl_idx)),
            };
            let liveness = if unit.is_mutated {
                Liveness::Live
            } else {
                Liveness::Constant
            };
            for (b_idx, (id, _span)) in unit.bindings.iter().enumerate() {
                let internal_name = make_internal_name(decl_idx, b_idx as u32);
                used_exports.insert(internal_name.clone());
                internal_exports.push(SplitPartInternalExport {
                    internal_export_name: internal_name,
                    body_idx,
                    var_decl_idx,
                    binding_idx: b_idx as u32,
                    local_name: RcStr::from(id.0.as_str()),
                    liveness,
                });
            }
        }

        // Partition external references into ESM vs general.
        let mut external_esm_references = Vec::new();
        for &r in &spec.external_references {
            if let Some(esm_ref) = ResolvedVc::try_downcast_type::<EsmAssetReference>(r) {
                external_esm_references.push(esm_ref);
            }
        }

        // Build cross-part imports & graph edges to earlier provider partitions.
        let mut part_imports = Vec::with_capacity(spec.part_links.len());
        let mut part_edges = Vec::new();

        for link in &spec.part_links {
            let provider = created_parts
                .get(link.provider_partition as usize)
                .copied()
                .with_context(|| {
                    format!(
                        "provider partition index {} out of bounds",
                        link.provider_partition
                    )
                })?;
            let provider_placeable: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>> =
                ResolvedVc::upcast(provider);
            let provider_mod: ResolvedVc<Box<dyn Module>> = ResolvedVc::upcast(provider);

            let mut link_refs = Vec::new();
            let mut link_bindings = Vec::new();

            if link.imported_decls.is_empty() && link.evaluate {
                let part_ref = EcmascriptModulePartReference::new_normal(
                    *provider_placeable,
                    ModulePart::evaluation(),
                    ExportUsage::evaluation(),
                )
                .to_resolved()
                .await?;
                let trait_ref = ResolvedVc::upcast::<Box<dyn ModuleReference>>(part_ref);
                let ref_impl = trait_ref.into_trait_ref().await?;
                part_edges.push((
                    RefData {
                        chunking_type: ref_impl.chunking_type().unwrap(),
                        binding_usage: ref_impl.binding_usage(),
                        reference: trait_ref,
                    },
                    provider_mod,
                ));
                link_refs.push(part_ref);
            } else {
                for &decl_idx in &link.imported_decls {
                    let unit = layout.units.get(decl_idx as usize).with_context(|| {
                        format!("imported declaration index {decl_idx} out of bounds")
                    })?;
                    let (body_idx, var_decl_idx) = match unit.location {
                        DeclLocation::BodyItem(b) => (b, None),
                        DeclLocation::VarDeclarator { body_idx, decl_idx } => {
                            (body_idx, Some(decl_idx))
                        }
                    };
                    let is_live = unit.is_mutated;
                    for (b_idx, _) in unit.bindings.iter().enumerate() {
                        let internal_name = make_internal_name(decl_idx, b_idx as u32);
                        let part_ref = EcmascriptModulePartReference::new_normal(
                            *provider_placeable,
                            ModulePart::internal(decl_idx),
                            ExportUsage::named(internal_name.clone()),
                        )
                        .to_resolved()
                        .await?;
                        let trait_ref = ResolvedVc::upcast::<Box<dyn ModuleReference>>(part_ref);
                        let ref_impl = trait_ref.into_trait_ref().await?;
                        part_edges.push((
                            RefData {
                                chunking_type: ref_impl.chunking_type().unwrap(),
                                binding_usage: ref_impl.binding_usage(),
                                reference: trait_ref,
                            },
                            provider_mod,
                        ));
                        link_refs.push(part_ref);
                        link_bindings.push(SplitPartImportBinding {
                            internal_export_name: internal_name,
                            body_idx,
                            var_decl_idx,
                            binding_idx: b_idx as u32,
                            is_live,
                        });
                    }
                }
            }

            part_imports.push(SplitPartImport {
                provider,
                references: link_refs,
                bindings: link_bindings,
            });
        }

        // Deterministic, collision-free part key derived from this part's own declarations
        // (`first_decl` is unique across disjoint partitions and stable across unrelated route
        // additions, preventing collisions even on ES2022 string export names containing commas).
        let first_decl = spec.decls.first().copied().unwrap_or(0);
        let part_key = if spec.is_init {
            RcStr::from("fragment init")
        } else if !spec.public_exports.is_empty() {
            let preview = spec
                .public_exports
                .iter()
                .take(3)
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(",");
            if spec.public_exports.len() > 3 {
                RcStr::from(format!(
                    "fragment {first_decl} ({preview},+{} more)",
                    spec.public_exports.len() - 3
                ))
            } else {
                RcStr::from(format!("fragment {first_decl} ({preview})"))
            }
        } else {
            RcStr::from(format!("fragment {first_decl} (shared)"))
        };

        let public_exports_for_facade = if create_all_facade {
            Some(
                public_exports
                    .iter()
                    .map(|(name, binding)| (name.clone(), binding.liveness))
                    .collect::<Vec<_>>(),
            )
        } else {
            None
        };

        let part = EcmascriptModuleSplitPart {
            full_module,
            locals_only,
            part_key,
            is_init: spec.is_init,
            kept_items,
            public_exports,
            internal_exports,
            external_esm_references,
            external_references: spec.external_references.clone(),
            part_imports,
        }
        .resolved_cell();

        if spec.is_init {
            init_part = Some(part);
        }
        if let Some(exports_meta) = public_exports_for_facade {
            for (name, liveness) in exports_meta {
                all_facade_exports.push((name, part, liveness));
            }
        }

        created_parts.push(part);
        outputs.push(SplitPartOutput {
            module: ResolvedVc::upcast(part),
            used_exports,
            part_edges,
        });
    }

    let all_facade = if create_all_facade {
        all_facade_exports.sort_by(|a, b| a.0.cmp(&b.0));
        let mut facade_edges =
            Vec::with_capacity(all_facade_exports.len() + usize::from(init_part.is_some()));
        let init_reference = if let Some(init_part) = init_part {
            let init_placeable: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>> =
                ResolvedVc::upcast(init_part);
            let init_mod: ResolvedVc<Box<dyn Module>> = ResolvedVc::upcast(init_part);
            let part_ref = EcmascriptModulePartReference::new_normal(
                *init_placeable,
                ModulePart::evaluation(),
                ExportUsage::evaluation(),
            )
            .to_resolved()
            .await?;
            let trait_ref = ResolvedVc::upcast::<Box<dyn ModuleReference>>(part_ref);
            let ref_impl = trait_ref.into_trait_ref().await?;
            facade_edges.push((
                RefData {
                    chunking_type: ref_impl.chunking_type().unwrap(),
                    binding_usage: ref_impl.binding_usage(),
                    reference: trait_ref,
                },
                init_mod,
            ));
            Some(part_ref)
        } else {
            None
        };

        let mut export_references = Vec::with_capacity(all_facade_exports.len());
        for (export_name, owner_part, liveness) in all_facade_exports {
            let owner_placeable: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>> =
                ResolvedVc::upcast(owner_part);
            let owner_mod: ResolvedVc<Box<dyn Module>> = ResolvedVc::upcast(owner_part);
            let part_ref = EcmascriptModulePartReference::new_normal(
                *owner_placeable,
                ModulePart::export(export_name.clone()),
                ExportUsage::named(export_name.clone()),
            )
            .to_resolved()
            .await?;
            let trait_ref = ResolvedVc::upcast::<Box<dyn ModuleReference>>(part_ref);
            let ref_impl = trait_ref.into_trait_ref().await?;
            facade_edges.push((
                RefData {
                    chunking_type: ref_impl.chunking_type().unwrap(),
                    binding_usage: ref_impl.binding_usage(),
                    reference: trait_ref,
                },
                owner_mod,
            ));
            export_references.push((export_name, part_ref, liveness));
        }

        let facade = EcmascriptModuleSplitAllFacade {
            full_module,
            locals_only,
            init_reference,
            export_references,
        }
        .resolved_cell();

        Some(SplitPartOutput {
            module: ResolvedVc::upcast(facade),
            used_exports: AutoSet::default(),
            part_edges: facade_edges,
        })
    } else {
        None
    };

    Ok(SplitModuleParts {
        parts: outputs,
        all_facade,
    }
    .cell())
}

// ---------------------------------------------------------------------------
// Zero-reanalysis codegen helpers used by `process_parse_result` in `lib.rs`
// ---------------------------------------------------------------------------

/// Resolved cross-part binding: `(provider, internal_export_name, local_id, is_live)`.
pub(crate) type CrossPartBinding = (
    ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    RcStr,
    Id,
    bool,
);

pub(crate) struct PreparedSplitPart {
    pub program: Program,
    /// Additional `export_name -> (Id, Span)` entries for internal `$local$` exports.
    pub extra_exports_ids: FxHashMap<RcStr, (Id, Span)>,
    /// Resolved cross-part binding ids `(provider, internal_export_name, local_id, is_live)`.
    pub cross_part_bindings: Vec<CrossPartBinding>,
    pub kept_body_indices: FxHashSet<u32>,
    /// For split multi-declarator `VarDecl` items: `body_idx -> kept declarator indices`.
    pub kept_var_decls: FxHashMap<u32, FxHashSet<u32>>,
    pub allowed_esm_references: FxHashSet<ResolvedVc<EsmAssetReference>>,
}

/// Build the sparse AST (preserving `module.body` and `VarDecl::decls` indices for `AstPath`
/// visitors) plus `extra_exports_ids` and resolved cross-part binding `Id`s without re-running
/// full declaration layout analysis.
pub(crate) fn prepare_split_part_program(
    part: &EcmascriptModuleSplitPart,
    orig_program: &Program,
) -> Result<PreparedSplitPart> {
    let Program::Module(orig_module) = orig_program else {
        bail!("split part requires Program::Module");
    };

    let kept_map: FxHashMap<u32, Option<&[u32]>> = part
        .kept_items
        .iter()
        .map(|(b, ds)| (*b, ds.as_deref()))
        .collect();
    let kept_body_indices: FxHashSet<u32> = part.kept_items.iter().map(|(b, _)| *b).collect();
    let mut kept_var_decls: FxHashMap<u32, FxHashSet<u32>> = FxHashMap::default();

    let mut body = Vec::with_capacity(orig_module.body.len());
    for (idx, item) in orig_module.body.iter().enumerate() {
        let Some(kept_decls) = kept_map.get(&(idx as u32)) else {
            body.push(ModuleItem::Stmt(Stmt::Empty(EmptyStmt { span: DUMMY_SP })));
            continue;
        };
        match kept_decls {
            None => body.push(item.clone()),
            Some(decls_to_keep) => {
                // Keep exact declarator indices by placing `Pat::Invalid` placeholders at dropped
                // slots so `VarDeclField::Decls(j)` AST paths remain valid during visitor pass.
                let keep_set: FxHashSet<u32> = decls_to_keep.iter().copied().collect();
                let mut cloned = item.clone();
                let var_decl = match &mut cloned {
                    ModuleItem::Stmt(Stmt::Decl(Decl::Var(v))) => Some(&mut **v),
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl {
                        decl: Decl::Var(v),
                        ..
                    })) => Some(&mut **v),
                    _ => None,
                };
                if let Some(var_decl) = var_decl {
                    for (j, d) in var_decl.decls.iter_mut().enumerate() {
                        if !keep_set.contains(&(j as u32)) {
                            *d = VarDeclarator {
                                span: DUMMY_SP,
                                name: Pat::Invalid(Invalid { span: DUMMY_SP }),
                                init: None,
                                definite: false,
                            };
                        }
                    }
                }
                kept_var_decls.insert(idx as u32, keep_set);
                body.push(cloned);
            }
        }
    }

    let mut extra_exports_ids = FxHashMap::default();
    for internal in &part.internal_exports {
        let (id, span) = extract_binding_at_location(
            orig_module,
            internal.body_idx,
            internal.var_decl_idx,
            internal.binding_idx,
        )
        .with_context(|| {
            format!(
                "missing internal export binding {} at body_idx={} var_decl_idx={:?} \
                 binding_idx={}",
                internal.internal_export_name,
                internal.body_idx,
                internal.var_decl_idx,
                internal.binding_idx
            )
        })?;
        extra_exports_ids.insert(internal.internal_export_name.clone(), (id, span));
    }

    let mut cross_part_bindings = Vec::new();
    for import in &part.part_imports {
        let provider: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>> =
            ResolvedVc::upcast(import.provider);
        for b in &import.bindings {
            let (local_id, _) =
                extract_binding_at_location(orig_module, b.body_idx, b.var_decl_idx, b.binding_idx)
                    .with_context(|| {
                        format!(
                            "missing cross-part binding {} at body_idx={} var_decl_idx={:?} \
                             binding_idx={}",
                            b.internal_export_name, b.body_idx, b.var_decl_idx, b.binding_idx
                        )
                    })?;
            cross_part_bindings.push((
                provider,
                b.internal_export_name.clone(),
                local_id,
                b.is_live,
            ));
        }
    }

    let allowed_esm_references: FxHashSet<_> =
        part.external_esm_references.iter().copied().collect();

    Ok(PreparedSplitPart {
        program: Program::Module(swc_core::ecma::ast::Module {
            span: orig_module.span,
            body,
            shebang: orig_module.shebang.clone(),
        }),
        extra_exports_ids,
        cross_part_bindings,
        kept_body_indices,
        kept_var_decls,
        allowed_esm_references,
    })
}

pub(crate) enum CrossPartReplacement {
    /// Scope-hoisted into the same merged module: replace `local_id` with `Ident(export, ctxt)`.
    LocalIdent(Ident),
    /// Separate module factory, live mutable binding: replace reads with `ns[export_key]`.
    LiveMember { ns: Ident, key: RcStr },
}

/// Generate hoisted `var local = ns[key];` statements for immutable cross-part imports, and collect
/// AST identifier replacements for scope-hoisted or live cross-part imports.
pub(crate) async fn generate_cross_part_bindings(
    cross_part_bindings: &[CrossPartBinding],
    chunking_context: Vc<Box<dyn ChunkingContext>>,
    scope_hoisting_context: ScopeHoistingContext<'_>,
) -> Result<(CodeGeneration, FxHashMap<Id, CrossPartReplacement>)> {
    let mut hoisted_stmts = Vec::new();
    let mut replacements = FxHashMap::default();

    for (provider, internal_export_name, local_id, is_live) in cross_part_bindings {
        let Some(ident) = ReferencedAsset::Some(*provider)
            .get_ident_resolved(
                chunking_context,
                Some(internal_export_name.clone()),
                scope_hoisting_context,
            )
            .await?
        else {
            continue;
        };

        match ident {
            ReferencedAssetIdent::LocalBinding { ident, ctxt, .. } => {
                replacements.insert(
                    local_id.clone(),
                    CrossPartReplacement::LocalIdent(Ident::new(
                        ident.as_str().into(),
                        DUMMY_SP,
                        ctxt,
                    )),
                );
            }
            ReferencedAssetIdent::Module {
                ctxt,
                export: Some(mangled_key),
                import_source,
            } => {
                let ns = Ident::new(
                    import_source.namespace_ident().into(),
                    DUMMY_SP,
                    ctxt.unwrap_or_default(),
                );
                if *is_live {
                    replacements.insert(
                        local_id.clone(),
                        CrossPartReplacement::LiveMember {
                            ns,
                            key: mangled_key,
                        },
                    );
                } else {
                    let local_ident = Ident::new(local_id.0.clone(), DUMMY_SP, local_id.1);
                    let key_expr: Expr = Expr::Lit(Lit::Str(Str {
                        span: DUMMY_SP,
                        value: mangled_key.as_str().into(),
                        raw: None,
                    }));
                    let stmt = quote!(
                        "var $local = $ns[$key];" as Stmt,
                        local = local_ident,
                        ns = ns,
                        key: Expr = key_expr,
                    );
                    hoisted_stmts.push(CodeGenerationHoistedStmt::new(
                        RcStr::from(format!("split_binding_{}_{:?}", local_id.0, local_id.1)),
                        stmt,
                    ));
                }
            }
            ReferencedAssetIdent::Module { export: None, .. } => {}
        }
    }

    Ok((CodeGeneration::hoisted_stmts(hoisted_stmts), replacements))
}

struct CrossPartIdentReplacer<'a> {
    replacements: &'a FxHashMap<Id, CrossPartReplacement>,
}

impl CrossPartIdentReplacer<'_> {
    fn make_expr(&self, rep: &CrossPartReplacement, span: Span, is_callee: bool) -> Expr {
        match rep {
            CrossPartReplacement::LocalIdent(id) => {
                Expr::Ident(Ident::new(id.sym.clone(), span, id.ctxt))
            }
            CrossPartReplacement::LiveMember { ns, key } => {
                let member = Expr::Member(MemberExpr {
                    span,
                    obj: Box::new(Expr::Ident(ns.clone())),
                    prop: MemberProp::Computed(ComputedPropName {
                        span: DUMMY_SP,
                        expr: Box::new(Expr::Lit(Lit::Str(Str {
                            span: DUMMY_SP,
                            value: key.as_str().into(),
                            raw: None,
                        }))),
                    }),
                });
                if is_callee {
                    Expr::Seq(SeqExpr {
                        span: DUMMY_SP,
                        exprs: vec![
                            Box::new(Expr::Lit(Lit::Num(Number {
                                span: DUMMY_SP,
                                value: 0.0,
                                raw: None,
                            }))),
                            Box::new(member),
                        ],
                    })
                } else {
                    member
                }
            }
        }
    }
}

impl VisitMut for CrossPartIdentReplacer<'_> {
    noop_visit_mut_type!();

    fn visit_mut_prop(&mut self, n: &mut Prop) {
        if let Prop::Shorthand(ident) = n
            && let Some(rep) = self.replacements.get(&ident.to_id())
        {
            let value = self.make_expr(rep, ident.span, false);
            *n = Prop::KeyValue(KeyValueProp {
                key: PropName::Ident(IdentName::new(ident.sym.clone(), ident.span)),
                value: Box::new(value),
            });
            return;
        }
        n.visit_mut_children_with(self);
    }

    fn visit_mut_call_expr(&mut self, n: &mut CallExpr) {
        if let Callee::Expr(callee) = &mut n.callee
            && let Expr::Ident(ident) = callee.unwrap_parens()
            && let Some(rep) = self.replacements.get(&ident.to_id())
        {
            **callee = self.make_expr(rep, ident.span, true);
            n.args.visit_mut_with(self);
            return;
        }
        n.visit_mut_children_with(self);
    }

    fn visit_mut_opt_call(&mut self, n: &mut OptCall) {
        if let Expr::Ident(ident) = n.callee.unwrap_parens()
            && let Some(rep) = self.replacements.get(&ident.to_id())
        {
            *n.callee = self.make_expr(rep, ident.span, true);
            n.args.visit_mut_with(self);
            return;
        }
        n.visit_mut_children_with(self);
    }

    fn visit_mut_tagged_tpl(&mut self, n: &mut TaggedTpl) {
        if let Expr::Ident(ident) = n.tag.unwrap_parens()
            && let Some(rep) = self.replacements.get(&ident.to_id())
        {
            *n.tag = self.make_expr(rep, ident.span, true);
            n.tpl.visit_mut_with(self);
            return;
        }
        n.visit_mut_children_with(self);
    }

    fn visit_mut_expr(&mut self, e: &mut Expr) {
        if let Expr::Ident(ident) = e
            && let Some(rep) = self.replacements.get(&ident.to_id())
        {
            *e = self.make_expr(rep, ident.span, false);
            return;
        }
        e.visit_mut_children_with(self);
    }
}

/// Apply cross-part identifier replacements (for scope-hoisted and live bindings) and prune
/// placeholder declarators and empty statements from the sparse split-part AST.
pub(crate) fn finalize_split_part_program(
    program: &mut Program,
    replacements: &FxHashMap<Id, CrossPartReplacement>,
) {
    let Program::Module(module) = program else {
        return;
    };

    // Prune placeholder `Pat::Invalid` declarators and empty statements inserted for unkept slots.
    module.body.retain_mut(|item| {
        if matches!(item, ModuleItem::Stmt(Stmt::Empty(_))) {
            return false;
        }
        if let ModuleItem::Stmt(Stmt::Decl(Decl::Var(var_decl))) = item {
            var_decl
                .decls
                .retain(|d| !matches!(d.name, Pat::Invalid(_)));
            if var_decl.decls.is_empty() {
                return false;
            }
        }
        true
    });

    if !replacements.is_empty() {
        let mut replacer = CrossPartIdentReplacer { replacements };
        module.visit_mut_with(&mut replacer);
    }
}
