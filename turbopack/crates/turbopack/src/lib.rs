#![feature(trivial_bounds)]
#![feature(min_specialization)]
#![recursion_limit = "256"]
#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]

pub mod evaluate_context;
pub mod global_module_ids;
pub mod module_options;
pub mod runtime_asset_context;
pub mod transition;

use std::mem::take;

use anyhow::{Context as _, Result, bail};
use module_options::{
    ConfiguredModuleType, ModuleOptions, ModuleOptionsContext, ModuleRule, ModuleRuleEffect,
    ModuleType, RuleCondition,
};
pub use runtime_asset_context::get_runtime_asset_context;
use tracing::{Instrument, field::Empty};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, TryJoinIterExt, ValueToString, Vc};
use turbo_tasks_fs::{FileSystemPath, glob::Glob};
pub use turbopack_core::condition;
use turbopack_core::{
    asset::Asset,
    compile_time_info::CompileTimeInfo,
    context::{AssetContext, ProcessResult},
    ident::{AssetIdent, Layer, is_redundant_rename},
    issue::{IssueExt, IssueSource, module::ModuleIssue},
    loader::{ResolvedWebpackLoaderItem, WebpackLoaderItem, WebpackLoaderItems},
    modified_source::ModifiedSource,
    module::{Module, ModuleSideEffects},
    node_addon_module::NodeAddonModule,
    output::{ExpandedOutputAssets, OutputAsset},
    raw_module::RawModule,
    reference_type::{
        CssReferenceSubType, EcmaScriptModulesReferenceSubType, EntryReferenceSubType, InnerAssets,
        ReferenceType,
    },
    renamed_source::RenamedSource,
    resolve::{
        ExternalTraced, ExternalType, ModulePart, ModuleResolveResult, ModuleResolveResultItem,
        ResolveResult, ResolveResultItem,
        options::{ConditionValue, ResolveOptions},
        origin::PlainResolveOrigin,
        parse::Request,
        resolve,
    },
    source::Source,
    source_map::SourceMapGenerationOptions,
    source_transform::SourceTransforms,
};
use turbopack_css::{CssModule, EcmascriptCssModule};
use turbopack_ecmascript::{
    AnalyzeMode, EcmascriptInputTransforms, EcmascriptModuleAsset, EcmascriptModuleAssetType,
    async_chunk::proxy::LazyCompilationProxyModule,
    module_canonicalization::{EcmascriptModuleCanonicalization, canonicalize_ecmascript_module},
    references::external_module::{
        CachedExternalModule, CachedExternalTracingMode, CachedExternalType,
    },
};
use turbopack_node::transforms::webpack::WebpackLoaders;
use turbopack_resolve::{
    resolve::resolve_options, resolve_options_context::ResolveOptionsContext,
    typescript::type_resolve,
};
use turbopack_static::{css::StaticUrlCssModule, ecma::StaticUrlJsModule};
use turbopack_wasm::{module_asset::WebAssemblyModuleAsset, source::WebAssemblySource};

use crate::{
    evaluate_context::{config_tracing_module_context, node_evaluate_asset_context},
    module_options::{
        CssOptionsContext, CustomModuleType, EcmascriptOptionsContext, TypescriptTransformOptions,
        webpack_loader_import_map,
    },
    transition::{Transition, TransitionOptions},
};

async fn apply_module_type(
    source: ResolvedVc<Box<dyn Source>>,
    module_asset_context: Vc<ModuleAssetContext>,
    module_type: Vc<ModuleType>,
    reference_type: ReferenceType,
    inner_assets: Option<ResolvedVc<InnerAssets>>,
) -> Result<Vc<ProcessResult>> {
    let module_options = module_asset_context.module_options_context().await?;
    let follow_reexports = module_options.follow_reexports;
    let module_fragments_enabled = module_options.module_fragments_enabled;
    let part = match &reference_type {
        ReferenceType::EcmaScriptModules(EcmaScriptModulesReferenceSubType::ImportPart(part)) => {
            Some(part)
        }
        _ => None,
    };
    let css_import_context = match reference_type {
        ReferenceType::Css(CssReferenceSubType::AtImport(import)) => import,
        _ => None,
    };
    let is_evaluation = matches!(&part, Some(ModulePart::Evaluation));
    // A standalone entry isn't canonicalized: nothing imports its exports, so a facade or module
    // fragments would have nothing to tree shake, and whether the module has reexports would
    // change the identity of the entry, which HMR can't follow when an edit adds or removes one.
    let is_standalone_entry = matches!(
        &reference_type,
        ReferenceType::Entry(EntryReferenceSubType {
            standalone: true,
            ..
        })
    );
    let is_lazy_dynamic_import = matches!(
        &reference_type,
        ReferenceType::EcmaScriptModules(EcmaScriptModulesReferenceSubType::LazyDynamicImport)
    );

    let module_type = &*module_type.await?;
    let module = match module_type {
        ModuleType::Ecmascript {
            preprocess,
            main,
            postprocess,
            options,
        }
        | ModuleType::EcmascriptExtensionless {
            preprocess,
            main,
            postprocess,
            options,
        }
        | ModuleType::Typescript {
            preprocess,
            main,
            postprocess,
            tsx: _,
            analyze_types: _,
            options,
        }
        | ModuleType::TypescriptDeclaration {
            preprocess,
            main,
            postprocess,
            options,
        } => {
            let context_for_module = match module_type {
                ModuleType::Typescript { analyze_types, .. } if *analyze_types => {
                    module_asset_context.with_types_resolving_enabled()
                }
                ModuleType::TypescriptDeclaration { .. } => {
                    module_asset_context.with_types_resolving_enabled()
                }
                _ => module_asset_context,
            }
            .to_resolved()
            .await?;
            let side_effect_free_packages = module_asset_context
                .module_options_context()
                .await?
                .side_effect_free_packages;
            let mut builder = EcmascriptModuleAsset::builder(
                source,
                ResolvedVc::upcast(context_for_module),
                EcmascriptInputTransforms::concat(ResolvedVc::deref_vec(vec![
                    *preprocess,
                    *main,
                    *postprocess,
                ]))
                .to_resolved()
                .await?,
                *options,
                module_asset_context
                    .compile_time_info()
                    .to_resolved()
                    .await?,
                side_effect_free_packages,
            );
            match module_type {
                ModuleType::Ecmascript { .. } => {
                    builder = builder.with_type(EcmascriptModuleAssetType::Ecmascript)
                }
                ModuleType::EcmascriptExtensionless { .. } => {
                    builder = builder.with_type(EcmascriptModuleAssetType::EcmascriptExtensionless)
                }
                ModuleType::Typescript {
                    tsx, analyze_types, ..
                } => {
                    builder = builder.with_type(EcmascriptModuleAssetType::Typescript {
                        tsx: *tsx,
                        analyze_types: *analyze_types,
                    })
                }
                ModuleType::TypescriptDeclaration { .. } => {
                    builder = builder.with_type(EcmascriptModuleAssetType::TypescriptDeclaration)
                }
                _ => unreachable!(),
            }

            if let Some(inner_assets) = inner_assets {
                builder = builder.with_inner_assets(inner_assets);
            }

            let module = builder.build().to_resolved().await?;
            if matches!(reference_type, ReferenceType::Runtime) {
                ResolvedVc::upcast(module)
            } else {
                // Check side effect free on the intermediate module before following reexports
                // This can skip the module earlier and could skip more modules than only doing it
                // at the end. Also we avoid parsing/analyzing the module in this
                // case, because we would need to parse/analyze it for reexports.
                if (follow_reexports || module_fragments_enabled) && is_evaluation {
                    // If we are tree shaking, skip the evaluation part if the module is marked as
                    // side effect free.
                    if *module.side_effects().await? == ModuleSideEffects::SideEffectFree {
                        return Ok(ProcessResult::Ignore.cell());
                    }
                }

                let canonicalization = if is_standalone_entry {
                    EcmascriptModuleCanonicalization::None
                } else if module_fragments_enabled {
                    EcmascriptModuleCanonicalization::ModuleFragments(
                        part.cloned().unwrap_or_else(ModulePart::facade),
                    )
                } else if follow_reexports {
                    EcmascriptModuleCanonicalization::FollowReexports(part.cloned())
                } else {
                    EcmascriptModuleCanonicalization::None
                };

                if is_lazy_dynamic_import {
                    ResolvedVc::upcast(
                        LazyCompilationProxyModule::new_deferred(*module, canonicalization)
                            .to_resolved()
                            .await?,
                    )
                } else {
                    ResolvedVc::upcast(
                        canonicalize_ecmascript_module(*module, canonicalization)
                            .to_resolved()
                            .await?,
                    )
                }
            }
        }
        ModuleType::Raw => ResolvedVc::upcast(RawModule::new(*source).to_resolved().await?),
        ModuleType::NodeAddon => {
            ResolvedVc::upcast(NodeAddonModule::new(*source).to_resolved().await?)
        }
        ModuleType::CssModule {
            source_map_generation_options,
        } => ResolvedVc::upcast(
            EcmascriptCssModule::new(
                *source,
                Vc::upcast(module_asset_context),
                *source_map_generation_options,
            )
            .to_resolved()
            .await?,
        ),

        ModuleType::Css {
            ty,
            source_map_generation_options,
            environment,
            lightningcss_features,
            module_css_debuggable_idents,
        } => ResolvedVc::upcast(
            CssModule::new(
                *source,
                Vc::upcast(module_asset_context),
                *source_map_generation_options,
                *ty,
                css_import_context.map(|c| *c),
                environment.as_deref().copied(),
                *lightningcss_features,
                *module_css_debuggable_idents,
            )
            .to_resolved()
            .await?,
        ),
        ModuleType::StaticUrlJs { tag } => ResolvedVc::upcast(
            StaticUrlJsModule::new(*source, tag.clone())
                .to_resolved()
                .await?,
        ),
        ModuleType::StaticUrlCss { tag } => ResolvedVc::upcast(
            StaticUrlCssModule::new(*source, tag.clone())
                .to_resolved()
                .await?,
        ),
        ModuleType::WebAssembly { source_ty } => ResolvedVc::upcast(
            WebAssemblyModuleAsset::new(
                WebAssemblySource::new(*source, *source_ty),
                Vc::upcast(module_asset_context),
            )
            .to_resolved()
            .await?,
        ),
        ModuleType::Custom(custom) => {
            custom
                .create_module(*source, module_asset_context, reference_type)
                .to_resolved()
                .await?
        }
    };

    if (follow_reexports || module_fragments_enabled) && is_evaluation {
        // If we are tree shaking, skip the evaluation part if the module is marked as
        // side effect free.
        if *module.side_effects().await? == ModuleSideEffects::SideEffectFree {
            return Ok(ProcessResult::Ignore.cell());
        }
    }

    Ok(ProcessResult::Module(module).cell())
}

#[turbo_tasks::value]
#[derive(Debug)]
pub struct ModuleAssetContext {
    pub transitions: ResolvedVc<TransitionOptions>,
    pub compile_time_info: ResolvedVc<CompileTimeInfo>,
    pub module_options_context: ResolvedVc<ModuleOptionsContext>,
    pub resolve_options_context: ResolvedVc<ResolveOptionsContext>,
    pub layer: Layer,
    transition: Option<ResolvedVc<Box<dyn Transition>>>,
    /// Whether to replace external resolutions with CachedExternalModules. Used with
    /// ModuleOptionsContext.enable_externals_tracing to handle transitive external dependencies.
    replace_externals: bool,
}

#[turbo_tasks::value_impl]
impl ModuleAssetContext {
    #[turbo_tasks::function]
    pub fn new(
        transitions: ResolvedVc<TransitionOptions>,
        compile_time_info: ResolvedVc<CompileTimeInfo>,
        module_options_context: ResolvedVc<ModuleOptionsContext>,
        resolve_options_context: ResolvedVc<ResolveOptionsContext>,
        layer: Layer,
    ) -> Vc<Self> {
        Self::cell(ModuleAssetContext {
            transitions,
            compile_time_info,
            module_options_context,
            resolve_options_context,
            transition: None,
            layer,
            replace_externals: true,
        })
    }

    #[turbo_tasks::function]
    pub fn new_transition(
        transitions: ResolvedVc<TransitionOptions>,
        compile_time_info: ResolvedVc<CompileTimeInfo>,
        module_options_context: ResolvedVc<ModuleOptionsContext>,
        resolve_options_context: ResolvedVc<ResolveOptionsContext>,
        layer: Layer,
        transition: ResolvedVc<Box<dyn Transition>>,
    ) -> Vc<Self> {
        Self::cell(ModuleAssetContext {
            transitions,
            compile_time_info,
            module_options_context,
            resolve_options_context,
            layer,
            transition: Some(transition),
            replace_externals: true,
        })
    }

    /// Doesn't replace external resolve results with a CachedExternalModule.
    #[turbo_tasks::function]
    pub fn new_without_replace_externals(
        transitions: ResolvedVc<TransitionOptions>,
        compile_time_info: ResolvedVc<CompileTimeInfo>,
        module_options_context: ResolvedVc<ModuleOptionsContext>,
        resolve_options_context: ResolvedVc<ResolveOptionsContext>,
        layer: Layer,
    ) -> Vc<Self> {
        Self::cell(ModuleAssetContext {
            transitions,
            compile_time_info,
            module_options_context,
            resolve_options_context,
            transition: None,
            layer,
            replace_externals: false,
        })
    }

    #[turbo_tasks::function]
    pub fn module_options_context(&self) -> Vc<ModuleOptionsContext> {
        *self.module_options_context
    }

    #[turbo_tasks::function]
    pub fn resolve_options_context(&self) -> Vc<ResolveOptionsContext> {
        *self.resolve_options_context
    }

    #[turbo_tasks::function]
    pub async fn with_types_resolving_enabled(self: Vc<Self>) -> Result<Vc<ModuleAssetContext>> {
        let this = self.await?;
        if this.is_types_resolving_enabled().await? {
            return Ok(self);
        }
        let resolve_options_context = *this
            .resolve_options_context
            .with_types_enabled()
            .to_resolved()
            .await?;

        Ok(ModuleAssetContext::new(
            *this.transitions,
            *this.compile_time_info,
            *this.module_options_context,
            resolve_options_context,
            this.layer.clone(),
        ))
    }
}

impl ModuleAssetContext {
    async fn is_types_resolving_enabled(&self) -> Result<bool> {
        let resolve_options_context = self.resolve_options_context.await?;
        Ok(resolve_options_context.enable_types && resolve_options_context.enable_typescript)
    }
    async fn process_with_transition_rules(
        self: Vc<Self>,
        source: ResolvedVc<Box<dyn Source>>,
        reference_type: ReferenceType,
    ) -> Result<Vc<ProcessResult>> {
        let this = self.await?;
        Ok(
            if let Some(transition) = this
                .transitions
                .await?
                .get_by_rules(source, &reference_type)
                .await?
            {
                transition.process(*source, self, reference_type)
            } else {
                self.process_default(source, reference_type).await?
            },
        )
    }

    async fn process_default(
        self: Vc<Self>,
        source: ResolvedVc<Box<dyn Source>>,
        reference_type: ReferenceType,
    ) -> Result<Vc<ProcessResult>> {
        process_default(self, source, reference_type, Vec::new()).await
    }
}

async fn process_default(
    module_asset_context: Vc<ModuleAssetContext>,
    source: ResolvedVc<Box<dyn Source>>,
    reference_type: ReferenceType,
    processed_rules: Vec<usize>,
) -> Result<Vc<ProcessResult>> {
    let span = tracing::info_span!(
        "process module",
        name = %source.ident().to_string().await?,
        layer = Empty,
        reference_type = display(&reference_type)
    );
    if !span.is_disabled() {
        // You can't await multiple times in the span macro call parameters.
        span.record("layer", module_asset_context.await?.layer.name().as_str());
    }

    process_default_internal(
        module_asset_context,
        source,
        reference_type,
        processed_rules,
    )
    .instrument(span)
    .await
}

/// Apply collected transforms to a module type.
/// For Ecmascript/Typescript variants: merge collected transforms into the module type.
/// For Custom: call extend_ecmascript_transforms() if any transforms exist.
/// For non-ecmascript types: warn if transforms exist, return unchanged.
async fn apply_module_rule_transforms(
    module_type: &mut ModuleType,
    collected_preprocess: &mut Vec<ResolvedVc<EcmascriptInputTransforms>>,
    collected_main: &mut Vec<ResolvedVc<EcmascriptInputTransforms>>,
    collected_postprocess: &mut Vec<ResolvedVc<EcmascriptInputTransforms>>,
    ident: ResolvedVc<AssetIdent>,
    current_source: ResolvedVc<Box<dyn Source>>,
) -> Result<()> {
    let has_transforms = !collected_preprocess.is_empty()
        || !collected_main.is_empty()
        || !collected_postprocess.is_empty();

    // If no transforms were collected, return early
    if !has_transforms {
        return Ok(());
    }

    match module_type {
        ModuleType::Ecmascript {
            preprocess,
            main,
            postprocess,
            ..
        }
        | ModuleType::Typescript {
            preprocess,
            main,
            postprocess,
            ..
        }
        | ModuleType::TypescriptDeclaration {
            preprocess,
            main,
            postprocess,
            ..
        }
        | ModuleType::EcmascriptExtensionless {
            preprocess,
            main,
            postprocess,
            ..
        } => {
            // Apply collected preprocess/main in order, then module type's transforms
            if !collected_preprocess.is_empty() {
                collected_preprocess.push(*preprocess);
                *preprocess = EcmascriptInputTransforms::concat(ResolvedVc::deref_vec(take(
                    collected_preprocess,
                )))
                .to_resolved()
                .await?;
            }

            if !collected_main.is_empty() {
                collected_main.push(*main);
                *main =
                    EcmascriptInputTransforms::concat(ResolvedVc::deref_vec(take(collected_main)))
                        .to_resolved()
                        .await?;
            }

            // Apply module type's postprocess first, then collected postprocess
            if !collected_postprocess.is_empty() {
                collected_postprocess.insert(0, *postprocess);
                *postprocess = EcmascriptInputTransforms::concat(ResolvedVc::deref_vec(take(
                    collected_postprocess,
                )))
                .to_resolved()
                .await?;
            }
        }
        ModuleType::Custom(custom_module_type) => {
            if has_transforms {
                // Combine collected transforms into single Vcs
                let combined_preprocess = EcmascriptInputTransforms::concat(ResolvedVc::deref_vec(
                    take(collected_preprocess),
                ));
                let combined_main =
                    EcmascriptInputTransforms::concat(ResolvedVc::deref_vec(take(collected_main)));
                let combined_postprocess = EcmascriptInputTransforms::concat(
                    ResolvedVc::deref_vec(take(collected_postprocess)),
                );

                match custom_module_type
                    .extend_ecmascript_transforms(
                        combined_preprocess,
                        combined_main,
                        combined_postprocess,
                    )
                    .to_resolved()
                    .await
                {
                    Ok(new_custom_module_type) => {
                        *custom_module_type = new_custom_module_type;
                    }
                    Err(_) => {
                        ModuleIssue::new(
                            *ident,
                            rcstr!("Invalid module type"),
                            rcstr!(
                                "The custom module type didn't accept the additional Ecmascript \
                                 transforms"
                            ),
                            Some(IssueSource::from_source_only(current_source)),
                        )
                        .to_resolved()
                        .await?
                        .emit();
                    }
                }
            }
        }
        other => {
            if has_transforms {
                ModuleIssue::new(
                    *ident,
                    rcstr!("Invalid module type"),
                    format!(
                        "The module type must be Ecmascript or Typescript to add Ecmascript \
                         transforms (got {})",
                        other
                    )
                    .into(),
                    Some(IssueSource::from_source_only(current_source)),
                )
                .to_resolved()
                .await?
                .emit();
                collected_preprocess.clear();
                collected_main.clear();
                collected_postprocess.clear();
            }
        }
    }
    Ok(())
}

/// Applies a `turbopackLoader` import attribute: runs the inline loader on `source` as a source
/// transform (also applying `rename_as` to the loader output).
async fn apply_inline_loader(
    module_asset_context: Vc<ModuleAssetContext>,
    module_options_context: &ModuleOptionsContext,
    source: ResolvedVc<Box<dyn Source>>,
    loader: &ResolvedWebpackLoaderItem,
    rename_as: Option<RcStr>,
) -> Result<ResolvedVc<Box<dyn Source>>> {
    let webpack_loaders_options = module_options_context
        .enable_webpack_loaders
        .as_ref()
        .context(
            "turbopackLoader import attributes require webpack loaders to be enabled \
             (enable_webpack_loaders)",
        )?
        .await?;
    let execution_context = module_options_context
        .execution_context
        .context("execution_context is required for turbopackLoader import attributes")?;
    let execution_context_value = execution_context.await?;

    let resolve_options_context = module_asset_context
        .resolve_options_context()
        .to_resolved()
        .await?;
    let generate_full_source_map = module_options_context
        .ecmascript
        .source_map_generation_options
        .full;

    let import_map = webpack_loader_import_map(
        webpack_loaders_options
            .loader_runner_package
            .map(|mapping| *mapping),
        webpack_loaders_options
            .schema_utils_package
            .map(|mapping| *mapping),
        Some(execution_context_value.project_path.clone()),
    );

    let evaluate_context = node_evaluate_asset_context(
        *execution_context,
        Some(import_map),
        None,
        Layer::new(rcstr!("webpack_loaders")),
        false,
    )
    .to_resolved()
    .await?;

    let loader_request = execution_context_value
        .project_path
        .get_relative_request_to(&loader.loader)
        .context("Loader path must be on project filesystem")?;
    let webpack_loader_item = WebpackLoaderItem {
        loader: loader_request,
        options: loader.options.clone(),
    };
    let loaders_vc = WebpackLoaderItems(vec![webpack_loader_item]).cell();
    let webpack_loaders = WebpackLoaders::new(
        *evaluate_context,
        *execution_context,
        loaders_vc,
        *webpack_loaders_options.target,
        webpack_loaders_options.mode.clone(),
        rename_as,
        *resolve_options_context,
        generate_full_source_map,
        config_tracing_module_context(*execution_context),
    )
    .to_resolved()
    .await?;

    let transforms = Vc::<SourceTransforms>::cell(vec![ResolvedVc::upcast(webpack_loaders)]);
    transforms
        .transform(*source, Vc::upcast(module_asset_context))
        .to_resolved()
        .await
}

/// Returns `true` if `requested` (the effect of a `turbopackModuleType` import attribute) is what
/// the module rules already do with `source` when it is imported without import attributes, so
/// that the attribute changes nothing.
///
/// This follows the rule processing in [process_default_internal] without creating a module:
/// - Source transforms that keep the ident (e.g. PostCSS, a loader without `as`) are applied and
///   rule matching continues.
/// - A source transform that changes the ident (e.g. a configured `type: 'text'` or `json`)
///   decides: the attribute is a no-op if its own transform, applied to the same source, results in
///   the same ident.
/// - Otherwise the first rule that selects a module type decides.
///
/// Rules are not matched again for a renamed source: when a webpack loader rule renames its
/// output (`rename_as`), the attribute is not a no-op, and the requested module type applies to
/// the original source without that rule's loaders.
async fn rules_select_module_type(
    module_asset_context: Vc<ModuleAssetContext>,
    options: Vc<ModuleOptions>,
    source: ResolvedVc<Box<dyn Source>>,
    module_type: &ConfiguredModuleType,
    requested: &ModuleRuleEffect,
) -> Result<bool> {
    let ident = source.ident().await?;
    let path = ident.path.clone();
    let reference_type =
        ReferenceType::EcmaScriptModules(EcmaScriptModulesReferenceSubType::Import);
    let mut current_source = source;
    for rule in options.await?.rules.iter() {
        if rule.matches(source, &path, &reference_type).await? {
            for effect in rule.effects() {
                match effect {
                    ModuleRuleEffect::ModuleType(selected) => {
                        return Ok(module_type.is_module_type(selected));
                    }
                    ModuleRuleEffect::Ignore => return Ok(false),
                    ModuleRuleEffect::SourceTransforms(transforms) => {
                        let transformed = transforms
                            .transform(*current_source, Vc::upcast(module_asset_context))
                            .to_resolved()
                            .await?;
                        let transformed_ident = transformed.ident().await?;
                        if *transformed_ident != *ident {
                            let ModuleRuleEffect::SourceTransforms(requested) = requested else {
                                return Ok(false);
                            };
                            let requested_ident = requested
                                .transform(*current_source, Vc::upcast(module_asset_context))
                                .ident()
                                .await?;
                            return Ok(*requested_ident == *transformed_ident);
                        }
                        current_source = transformed;
                    }
                    ModuleRuleEffect::ExtendEcmascriptTransforms { .. } => {}
                }
            }
        }
    }
    Ok(false)
}

async fn process_default_internal(
    module_asset_context: Vc<ModuleAssetContext>,
    source: ResolvedVc<Box<dyn Source>>,
    reference_type: ReferenceType,
    processed_rules: Vec<usize>,
) -> Result<Vc<ProcessResult>> {
    let ident = source.ident().to_resolved().await?;
    let ident_ref = ident.await?;
    let path_ref = &ident_ref.path;
    let options = ModuleOptions::new(
        path_ref.parent(),
        module_asset_context.module_options_context(),
        module_asset_context.resolve_options_context(),
    );

    let inner_assets = match &reference_type {
        ReferenceType::Internal(inner_assets) => Some(*inner_assets),
        _ => None,
    };
    let mut current_source = source;
    let mut current_module_type = None;

    // Handle turbopackLoader/turbopackAs/turbopackModuleType import attributes: apply the inline
    // loader (if any) as source transform, rename the source, then apply the module type (if any)
    // directly, overriding the module rules.
    if let ReferenceType::EcmaScriptModules(
        EcmaScriptModulesReferenceSubType::ImportWithTurbopackUse {
            ref loader,
            ref rename_as,
            ref module_type,
        },
    ) = reference_type
    {
        let module_options_context = module_asset_context.module_options_context().await?;
        if let Some(loader) = loader {
            current_source = apply_inline_loader(
                module_asset_context,
                &module_options_context,
                current_source,
                loader,
                rename_as.clone(),
            )
            .await?;
        } else if let Some(rename_as) = rename_as
            // A redundant rename keeps the original ident. Wrapping the source anyway would
            // create a second module with the same ident as an import without the attribute.
            && !is_redundant_rename(rename_as, &path_ref.path)
        {
            current_source = ResolvedVc::upcast(
                RenamedSource::new(*current_source, rename_as.clone())
                    .to_resolved()
                    .await?,
            );
        }

        // If turbopackModuleType is specified, skip rule matching and directly
        // apply the requested module type. Types implemented as source transforms
        // (including ecmascript and typescript) are re-processed below.
        if let Some(type_str) = module_type {
            let configured = ConfiguredModuleType::parse(type_str)?;
            let effect = configured
                .clone()
                .into_effect(
                    None,
                    module_options_context.css.source_map_generation_options,
                    Default::default(),
                )
                .await?;
            // Skip a module type that the module rules already apply, so the import is processed
            // like an import without the attribute. Not after an inline loader: its output keeps
            // the ident of the original file, so it must stay a separate module from an import
            // of the file without the attributes.
            let is_noop = loader.is_none()
                && rules_select_module_type(
                    module_asset_context,
                    options,
                    current_source,
                    &configured,
                    &effect,
                )
                .await?;
            match effect {
                _ if is_noop => {}
                ModuleRuleEffect::ModuleType(module_type) => {
                    // The module differs from the one the module rules create for this file
                    // (different type, and no rule transforms such as PostCSS), so give it its
                    // own ident. Otherwise an import of the same file without the attribute would
                    // create a second module with the same ident.
                    let source = ResolvedVc::upcast(
                        ModifiedSource::new(
                            *current_source,
                            format!("turbopackModuleType {type_str}").into(),
                        )
                        .to_resolved()
                        .await?,
                    );
                    return apply_module_type(
                        source,
                        module_asset_context,
                        module_type.cell(),
                        reference_type,
                        inner_assets,
                    )
                    .await;
                }
                ModuleRuleEffect::SourceTransforms(transforms) => {
                    current_source = transforms
                        .transform(*current_source, Vc::upcast(module_asset_context))
                        .to_resolved()
                        .await?;
                    // Fall through to re-process with new ident
                }
                _ => bail!("Unexpected module rule effect for turbopackModuleType"),
            }
        }

        // Process the (possibly loaded, renamed or transformed) source like an import without
        // import attributes: from the beginning, so the new extension is matched by the correct
        // rules, and with a plain Import reference type, so the attributes aren't applied again
        // when a rule changes the ident (which would also cause an infinite loop). If the
        // attributes changed nothing (e.g. a module type that the rules already apply), this
        // results in the same module as an import without them.
        {
            let plain_reference_type =
                ReferenceType::EcmaScriptModules(EcmaScriptModulesReferenceSubType::Import);
            if let Some(transition) = module_asset_context
                .await?
                .transitions
                .await?
                .get_by_rules(current_source, &plain_reference_type)
                .await?
            {
                return Ok(transition.process(
                    *current_source,
                    module_asset_context,
                    plain_reference_type,
                ));
            } else {
                return Box::pin(process_default(
                    module_asset_context,
                    current_source,
                    plain_reference_type,
                    processed_rules,
                ))
                .await;
            }
        }
    }

    // Collect transforms from ExtendEcmascriptTransforms effects.
    // They will be applied when ModuleType is set.
    let mut collected_preprocess: Vec<ResolvedVc<EcmascriptInputTransforms>> = Vec::new();
    let mut collected_main: Vec<ResolvedVc<EcmascriptInputTransforms>> = Vec::new();
    let mut collected_postprocess: Vec<ResolvedVc<EcmascriptInputTransforms>> = Vec::new();

    let options_value = options.await?;
    'outer: for (i, rule) in options_value.rules.iter().enumerate() {
        if processed_rules.contains(&i) {
            continue;
        }
        if rule.matches(source, path_ref, &reference_type).await? {
            for effect in rule.effects() {
                match effect {
                    ModuleRuleEffect::Ignore => {
                        return Ok(ProcessResult::Ignore.cell());
                    }
                    ModuleRuleEffect::SourceTransforms(transforms) => {
                        current_source = transforms
                            .transform(*current_source, Vc::upcast(module_asset_context))
                            .to_resolved()
                            .await?;
                        if current_source.ident().to_resolved().await? != ident {
                            // The ident has been changed, so we need to apply new rules.
                            if let Some(transition) = module_asset_context
                                .await?
                                .transitions
                                .await?
                                .get_by_rules(current_source, &reference_type)
                                .await?
                            {
                                return Ok(transition.process(
                                    *current_source,
                                    module_asset_context,
                                    reference_type,
                                ));
                            } else {
                                let mut processed_rules = processed_rules.clone();
                                processed_rules.push(i);
                                return Box::pin(process_default(
                                    module_asset_context,
                                    current_source,
                                    reference_type,
                                    processed_rules,
                                ))
                                .await;
                            }
                        }
                    }
                    ModuleRuleEffect::ModuleType(module) => {
                        // Apply any collected transforms to this module type and exit rule
                        // processing. Once a ModuleType is determined, we
                        // stop processing further rules.
                        let mut module = module.clone();
                        apply_module_rule_transforms(
                            &mut module,
                            &mut collected_preprocess,
                            &mut collected_main,
                            &mut collected_postprocess,
                            ident,
                            current_source,
                        )
                        .await?;
                        current_module_type = Some(module);
                        break 'outer;
                    }
                    ModuleRuleEffect::ExtendEcmascriptTransforms {
                        preprocess: extend_preprocess,
                        main: extend_main,
                        postprocess: extend_postprocess,
                    } => {
                        // Collect transforms. They will be applied when ModuleType is set.
                        collected_preprocess.push(*extend_preprocess);
                        collected_main.push(*extend_main);
                        collected_postprocess.push(*extend_postprocess);
                    }
                }
            }
        }
    }

    let Some(module_type) = current_module_type else {
        return Ok(ProcessResult::Unknown(current_source).cell());
    };

    let module = apply_module_type(
        current_source,
        module_asset_context,
        module_type.cell(),
        reference_type,
        inner_assets,
    )
    .await?;

    Ok(module)
}

/// `prune` skips matching files as the graph is walked, rather than filtering them out of the
/// result afterwards.
#[turbo_tasks::function]
pub async fn externals_tracing_module_context(
    compile_time_info: Vc<CompileTimeInfo>,
    resolve_typescript: bool,
    prune: Option<(FileSystemPath, ResolvedVc<Glob>)>,
    trace_file_references: bool,
) -> Result<Vc<ModuleAssetContext>> {
    let mut extensions = vec![rcstr!(".js"), rcstr!(".node"), rcstr!(".json")];
    if resolve_typescript {
        extensions.insert(0, rcstr!(".ts"));
    }

    let prune_rules = match prune {
        Some((base, glob)) => vec![ModuleRule::new(
            RuleCondition::ResourcePathGlob {
                base,
                glob: glob.await?,
            },
            vec![ModuleRuleEffect::Ignore],
        )],
        None => vec![],
    };

    let resolve_options = ResolveOptionsContext {
        custom_extensions: Some(extensions),
        emulate_environment: Some(compile_time_info.await?.environment),
        loose_errors: true,
        collect_affecting_sources: true,
        custom_conditions: vec![rcstr!("node")],
        module_sync: ConditionValue::Unknown,
        ..Default::default()
    };

    Ok(ModuleAssetContext::new_without_replace_externals(
        Default::default(),
        compile_time_info,
        // This config should be kept in sync with
        // turbopack/crates/turbopack-tracing/tests/node-file-trace.rs and
        // turbopack/crates/turbopack-tracing/tests/unit.rs and
        // turbopack/crates/turbopack/src/lib.rs and
        // turbopack/crates/turbopack-nft/src/nft.rs
        ModuleOptionsContext {
            ecmascript: EcmascriptOptionsContext {
                enable_typescript_transform: Some(
                    TypescriptTransformOptions::default().resolved_cell(),
                ),
                // enable_types should not be enabled here. It gets set automatically when a TS file
                // is encountered.
                source_map_generation_options: SourceMapGenerationOptions::NONE,
                ..Default::default()
            },
            css: CssOptionsContext {
                source_map_generation_options: SourceMapGenerationOptions::NONE,
                enable_raw_css: true,
                ..Default::default()
            },
            // Environment is not passed in order to avoid downleveling JS / CSS for
            // node-file-trace.
            environment: None,
            analyze_mode: AnalyzeMode {
                is_codegen: false,
                trace_file_references,
            },
            module_rules: prune_rules,
            // Disable tree shaking. Even side-effect-free imports need to be traced, as they will
            // execute at runtime.
            ..Default::default()
        }
        .cell(),
        resolve_options.cell(),
        Layer::new(rcstr!("externals-tracing")),
    ))
}

#[turbo_tasks::value_impl]
impl AssetContext for ModuleAssetContext {
    #[turbo_tasks::function]
    fn compile_time_info(&self) -> Vc<CompileTimeInfo> {
        *self.compile_time_info
    }

    fn layer(&self) -> Layer {
        self.layer.clone()
    }

    #[turbo_tasks::function]
    async fn resolve_options(
        self: Vc<Self>,
        origin_path: FileSystemPath,
    ) -> Result<Vc<ResolveOptions>> {
        let this = self.await?;
        let module_asset_context = if let Some(transition) = this.transition {
            transition.process_context(self)
        } else {
            self
        };
        // TODO move `apply_commonjs/esm_resolve_options` etc. to here
        let options = resolve_options(
            origin_path.parent(),
            *module_asset_context.await?.resolve_options_context,
        );
        // Inject the turbopack-ecmascript-runtime import map so that
        // @turbopack/* built-in modules and @vercel/turbopack-ecmascript-runtime/*
        // paths are always resolvable.
        let runtime_import_map = turbopack_ecmascript_runtime::turbopack_runtime_import_map()
            .to_resolved()
            .await?;
        Ok(options.with_extended_import_map(*runtime_import_map))
    }

    #[turbo_tasks::function]
    async fn resolve_asset(
        self: Vc<Self>,
        origin_path: FileSystemPath,
        request: Vc<Request>,
        resolve_options: Vc<ResolveOptions>,
        reference_type: ReferenceType,
    ) -> Result<Vc<ModuleResolveResult>> {
        let context_path = origin_path.parent();

        let result = resolve(
            context_path,
            reference_type.clone(),
            request,
            resolve_options,
        );

        let mut result = self.process_resolve_result(*result.to_resolved().await?, reference_type);
        let this = self.await?;
        if this.is_types_resolving_enabled().await? {
            let types_result = type_resolve(
                Vc::upcast(PlainResolveOrigin::new(Vc::upcast(self), origin_path)),
                request,
            );

            result = ModuleResolveResult::alternatives(vec![result, types_result]);
        }

        Ok(result)
    }

    #[turbo_tasks::function]
    async fn process_resolve_result(
        self: Vc<Self>,
        result: Vc<ResolveResult>,
        reference_type: ReferenceType,
    ) -> Result<Vc<ModuleResolveResult>> {
        let this = self.await?;

        let replace_externals = this.replace_externals;

        let result = result.await?;

        let result = result
            .map_primary_items(|item| {
                let reference_type = reference_type.clone();
                async move {
                    Ok(match item {
                        ResolveResultItem::Source(source) => {
                            match &*self.process(*source, reference_type).await? {
                                ProcessResult::Module(module) => {
                                    ModuleResolveResultItem::Module(*module)
                                }
                                ProcessResult::Unknown(source) => {
                                    ModuleResolveResultItem::Unknown {
                                        source: *source,
                                        import: None,
                                    }
                                }
                                ProcessResult::Ignore => ModuleResolveResultItem::Ignore,
                            }
                        }
                        ResolveResultItem::External {
                            name,
                            ty,
                            traced,
                            target,
                        } => {
                            let replacement = if replace_externals {
                                // Determine the package folder, `target` is the full path to the
                                // resolved file.
                                let target = if let Some(mut target) = target {
                                    loop {
                                        let parent = target.parent();
                                        if parent.is_root() {
                                            break;
                                        }
                                        if parent.file_name() == "node_modules" {
                                            break;
                                        }
                                        if parent.file_name().starts_with("@")
                                            && parent.parent().file_name() == "node_modules"
                                        {
                                            break;
                                        }
                                        target = parent;
                                    }
                                    Some(target)
                                } else {
                                    None
                                };

                                let analyze_mode = if traced == ExternalTraced::Traced
                                    && let Some(options) = &self
                                        .module_options_context()
                                        .await?
                                        .enable_externals_tracing
                                {
                                    // result.affecting_sources can be ignored for tracing, as this
                                    // request will later be resolved relative to tracing_root (or
                                    // the .next/node_modules/lodash-1238123 symlink) anyway.

                                    let options = options.await?;
                                    let origin = PlainResolveOrigin::new(
                                        Vc::upcast(externals_tracing_module_context(
                                            *options.compile_time_info,
                                            /* resolve_typescript */ false,
                                            /* prune */ None,
                                            /* trace_file_references */ true,
                                        )),
                                        // If target is specified, a symlink will be created to
                                        // make the folder
                                        // itself available, but we still need to trace
                                        // resolving the individual file(s) inside the package.
                                        target
                                            .as_ref()
                                            .unwrap_or(&options.tracing_root)
                                            .join("_")?,
                                    );
                                    CachedExternalTracingMode::Traced {
                                        origin: ResolvedVc::upcast(origin.to_resolved().await?),
                                    }
                                } else {
                                    CachedExternalTracingMode::Untraced
                                };

                                // Only read here, so other resolve results don't depend on it.
                                let import_externals = self
                                    .module_options_context()
                                    .await?
                                    .ecmascript
                                    .import_externals;
                                replace_external(&name, ty, target, import_externals, analyze_mode)
                                    .await?
                            } else {
                                None
                            };

                            replacement
                                .unwrap_or_else(|| ModuleResolveResultItem::External { name, ty })
                        }
                        ResolveResultItem::Ignore => ModuleResolveResultItem::Ignore,
                        ResolveResultItem::Empty => ModuleResolveResultItem::Empty,
                        ResolveResultItem::Error(e) => ModuleResolveResultItem::Error(e),
                        ResolveResultItem::Custom(u8) => ModuleResolveResultItem::Custom(u8),
                    })
                }
            })
            .await?;

        Ok(result.cell())
    }

    #[turbo_tasks::function]
    async fn process(
        self: Vc<Self>,
        asset: ResolvedVc<Box<dyn Source>>,
        reference_type: ReferenceType,
    ) -> Result<Vc<ProcessResult>> {
        let this = self.await?;
        if let Some(transition) = this.transition {
            Ok(transition.process(*asset, self, reference_type))
        } else {
            Ok(self
                .process_with_transition_rules(asset, reference_type)
                .await?)
        }
    }

    #[turbo_tasks::function]
    async fn with_transition(&self, transition: RcStr) -> Result<Vc<Box<dyn AssetContext>>> {
        Ok(
            if let Some(transition) = self.transitions.await?.get_named(transition) {
                Vc::upcast(ModuleAssetContext::new_transition(
                    *self.transitions,
                    *self.compile_time_info,
                    *self.module_options_context,
                    *self.resolve_options_context,
                    self.layer.clone(),
                    *transition,
                ))
            } else {
                // TODO report issue
                Vc::upcast(ModuleAssetContext::new(
                    *self.transitions,
                    *self.compile_time_info,
                    *self.module_options_context,
                    *self.resolve_options_context,
                    self.layer.clone(),
                ))
            },
        )
    }
}

#[turbo_tasks::function]
pub async fn emit_asset(asset: Vc<Box<dyn OutputAsset>>) -> Result<()> {
    asset
        .content()
        .write(asset.path().owned().await?)
        .as_side_effect()
        .await?;

    Ok(())
}

#[turbo_tasks::function]
pub async fn emit_assets_into_dir(
    assets: Vc<ExpandedOutputAssets>,
    output_dir: FileSystemPath,
) -> Result<()> {
    let assets = assets.await?;
    let paths = assets.iter().map(|&asset| asset.path()).try_join().await?;
    for (&asset, path) in assets.iter().zip(paths.iter()) {
        if path.is_inside_ref(&output_dir) {
            emit_asset(*asset).as_side_effect().await?;
        }
    }
    Ok(())
}

#[turbo_tasks::function(operation, root)]
pub async fn emit_assets_into_dir_operation(
    assets: ResolvedVc<ExpandedOutputAssets>,
    output_dir: FileSystemPath,
) -> Result<()> {
    emit_assets_into_dir(*assets, output_dir)
        .as_side_effect()
        .await?;
    Ok(())
}

/// Replaces the externals in the result with `ExternalModuleAsset` instances.
pub async fn replace_external(
    name: &RcStr,
    ty: ExternalType,
    target: Option<FileSystemPath>,
    import_externals: bool,
    analyze_mode: CachedExternalTracingMode,
) -> Result<Option<ModuleResolveResultItem>> {
    let external_type = match ty {
        ExternalType::CommonJs => CachedExternalType::CommonJs,
        ExternalType::EcmaScriptModule => {
            if import_externals {
                CachedExternalType::EcmaScriptViaImport
            } else {
                CachedExternalType::EcmaScriptViaRequire
            }
        }
        ExternalType::Global => CachedExternalType::Global,
        ExternalType::Script => CachedExternalType::Script,
        ExternalType::Url => {
            // we don't want to wrap url externals.
            return Ok(None);
        }
    };

    let module = CachedExternalModule::new(name.clone(), target, external_type, analyze_mode)
        .to_resolved()
        .await?;

    Ok(Some(ModuleResolveResultItem::Module(ResolvedVc::upcast(
        module,
    ))))
}
