pub(crate) mod custom_module_type;
pub mod match_mode;
pub mod module_options_context;
pub mod module_rule;
pub mod rule_condition;
pub mod transition_rule;

use anyhow::{Context, Result};
pub use custom_module_type::CustomModuleType;
pub use module_options_context::*;
pub use module_rule::*;
pub use rule_condition::*;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, TryJoinIterExt, Vc};
use turbo_tasks_fs::{
    FileSystemPath,
    glob::{Glob, GlobOptions},
};
use turbopack_core::{
    ident::Layer,
    reference_type::{
        CssReferenceSubType, EcmaScriptModulesReferenceSubType, ReferenceTypeCondition,
        UrlReferenceSubType,
    },
    resolve::options::{ImportMap, ImportMapping},
};
use turbopack_css::CssModuleType;
use turbopack_ecmascript::{
    EcmascriptInputTransform, EcmascriptInputTransforms, EcmascriptOptions, SpecifiedModuleType,
    bytes_source_transform::BytesSourceTransform, json_source_transform::JsonSourceTransform,
    text_source_transform::TextSourceTransform, transform::PresetEnvConfig,
};
use turbopack_mdx::MdxTransform;
use turbopack_node::{
    execution_context::ExecutionContext,
    transforms::{
        postcss::PostCssTransform, rename::RenameSourceTransform, webpack::WebpackLoaders,
    },
};
use turbopack_resolve::resolve_options_context::ResolveOptionsContext;
use turbopack_wasm::source::WebAssemblySourceType;

use crate::evaluate_context::{config_tracing_module_context, node_evaluate_asset_context};

#[turbo_tasks::function]
pub(crate) fn package_import_map_from_import_mapping(
    package_name: RcStr,
    package_mapping: ResolvedVc<ImportMapping>,
) -> Vc<ImportMap> {
    let mut import_map = ImportMap::default();
    import_map.insert_exact_alias(
        RcStr::from(format!("@vercel/turbopack/{package_name}")),
        package_mapping,
    );
    import_map.cell()
}

#[turbo_tasks::function]
pub(crate) fn package_import_map_from_context(
    package_name: RcStr,
    context_path: FileSystemPath,
) -> Vc<ImportMap> {
    let mut import_map = ImportMap::default();
    import_map.insert_exact_alias(
        RcStr::from(format!("@vercel/turbopack/{package_name}")),
        ImportMapping::PrimaryAlternative(package_name, Some(context_path)).resolved_cell(),
    );
    import_map.cell()
}

pub(crate) fn webpack_loader_import_map(
    loader_runner_package: Option<ResolvedVc<ImportMapping>>,
    schema_utils_package: Option<ResolvedVc<ImportMapping>>,
    context_path: Option<FileSystemPath>,
) -> Vc<ImportMap> {
    // Only include `context_path` in the task cache key when at least one package mapping is
    // absent and must be resolved relative to it, so callers with explicit mappings share one
    // ImportMap, evaluate AssetContext, and worker pool.
    let context_path = if loader_runner_package.is_none() || schema_utils_package.is_none() {
        context_path
    } else {
        None
    };
    webpack_loader_import_map_internal(
        loader_runner_package.map(|mapping| *mapping),
        schema_utils_package.map(|mapping| *mapping),
        context_path,
    )
}

#[turbo_tasks::function]
fn webpack_loader_import_map_internal(
    loader_runner_package: Option<ResolvedVc<ImportMapping>>,
    schema_utils_package: Option<ResolvedVc<ImportMapping>>,
    context_path: Option<FileSystemPath>,
) -> Result<Vc<ImportMap>> {
    let mut import_map = ImportMap::default();
    for (package_name, mapping) in [
        (rcstr!("loader-runner"), loader_runner_package),
        (rcstr!("schema-utils"), schema_utils_package),
    ] {
        let mapping = match mapping {
            Some(mapping) => mapping,
            None => ImportMapping::PrimaryAlternative(
                package_name.clone(),
                Some(
                    context_path
                        .clone()
                        .context("loader package resolution requires a context path")?,
                ),
            )
            .resolved_cell(),
        };
        import_map.insert_exact_alias(
            RcStr::from(format!("@vercel/turbopack/{package_name}")),
            mapping,
        );
    }
    Ok(import_map.cell())
}

async fn rule_condition_from_webpack_condition_glob(
    execution_context: ResolvedVc<ExecutionContext>,
    glob: &RcStr,
) -> Result<RuleCondition> {
    Ok(if glob.contains('/') {
        RuleCondition::ResourcePathGlob {
            base: execution_context.project_path().owned().await?,
            glob: Glob::new(glob.clone(), GlobOptions::default()).await?,
        }
    } else {
        RuleCondition::ResourceBasePathGlob(Glob::new(glob.clone(), GlobOptions::default()).await?)
    })
}

async fn rule_condition_from_webpack_condition(
    execution_context: ResolvedVc<ExecutionContext>,
    builtin_conditions: &dyn WebpackLoaderBuiltinConditionSet,
    webpack_loader_condition: &ConditionItem,
) -> Result<RuleCondition> {
    Ok(match webpack_loader_condition {
        ConditionItem::All(conds) => RuleCondition::All(
            conds
                .iter()
                .map(|c| {
                    rule_condition_from_webpack_condition(execution_context, builtin_conditions, c)
                })
                .try_join()
                .await?,
        ),
        ConditionItem::Any(conds) => RuleCondition::Any(
            conds
                .iter()
                .map(|c| {
                    rule_condition_from_webpack_condition(execution_context, builtin_conditions, c)
                })
                .try_join()
                .await?,
        ),
        ConditionItem::Not(cond) => RuleCondition::Not(Box::new(
            Box::pin(rule_condition_from_webpack_condition(
                execution_context,
                builtin_conditions,
                cond,
            ))
            .await?,
        )),
        ConditionItem::Builtin(name) => match builtin_conditions.match_condition(name) {
            WebpackLoaderBuiltinConditionSetMatch::Matched => RuleCondition::True,
            WebpackLoaderBuiltinConditionSetMatch::Unmatched => RuleCondition::False,
            WebpackLoaderBuiltinConditionSetMatch::Invalid => {
                // We don't expect the user to hit this because whatever deserailizes the user
                // configuration should validate conditions itself
                anyhow::bail!("{name:?} is not a valid built-in condition")
            }
        },
        ConditionItem::Base {
            path,
            content,
            query,
            content_type,
        } => {
            let mut rule_conditions = Vec::new();
            match &path {
                Some(ConditionPath::Glob(glob)) => rule_conditions.push(
                    rule_condition_from_webpack_condition_glob(execution_context, glob).await?,
                ),
                Some(ConditionPath::Regex(regex)) => {
                    rule_conditions.push(RuleCondition::ResourcePathEsRegex(regex.await?));
                }
                None => {}
            }
            match &query {
                Some(ConditionQuery::Constant(value)) => {
                    rule_conditions.push(RuleCondition::ResourceQueryEquals(value.clone().into()));
                }
                Some(ConditionQuery::Regex(regex)) => {
                    rule_conditions.push(RuleCondition::ResourceQueryEsRegex(regex.await?));
                }
                None => {}
            }
            match &content_type {
                Some(ConditionContentType::Glob(glob)) => {
                    rule_conditions.push(RuleCondition::ContentTypeGlob(
                        Glob::new(glob.clone(), GlobOptions::default()).await?,
                    ));
                }
                Some(ConditionContentType::Regex(regex)) => {
                    rule_conditions.push(RuleCondition::ContentTypeEsRegex(regex.await?));
                }
                None => {}
            }
            // Add the content condition last since matching requires a more expensive file read.
            if let Some(content) = content {
                rule_conditions.push(RuleCondition::ResourceContentEsRegex(content.await?));
            }
            RuleCondition::All(rule_conditions)
        }
    })
}

#[turbo_tasks::value(cell = "new", eq = "manual")]
pub struct ModuleOptions {
    pub rules: Vec<ModuleRule>,
    // Directory-selected options before any rule-specific effects.
    pub(crate) ecmascript_options: ResolvedVc<EcmascriptOptions>,
    /// The module type of an ES module (`.mjs`) in this directory, for generated modules that
    /// are processed as ES modules without matching the module rules.
    pub(crate) esm_module_type: ResolvedVc<ModuleType>,
}

#[turbo_tasks::value_impl]
impl ModuleOptions {
    #[turbo_tasks::function]
    pub async fn new(
        path: FileSystemPath,
        module_options_context: Vc<ModuleOptionsContext>,
        resolve_options_context: Vc<ResolveOptionsContext>,
    ) -> Result<Vc<ModuleOptions>> {
        let ModuleOptionsContext {
            css: CssOptionsContext { enable_raw_css, .. },
            ref enable_postcss_transform,
            ref enable_webpack_loaders,
            ref rules,
            ..
        } = *module_options_context.await?;

        if !rules.is_empty() {
            for (condition, new_context) in rules.iter() {
                if condition.matches(&path) {
                    return Ok(ModuleOptions::new(
                        path,
                        **new_context,
                        resolve_options_context,
                    ));
                }
            }
        }

        let need_path = (!enable_raw_css
            && if let Some(options) = enable_postcss_transform {
                let options = options.await?;
                options.postcss_package.is_none()
            } else {
                false
            })
            || if let Some(options) = enable_webpack_loaders {
                let options = options.await?;
                options.loader_runner_package.is_none() || options.schema_utils_package.is_none()
            } else {
                false
            };

        Ok(Self::new_internal(
            need_path.then_some(path),
            module_options_context,
            resolve_options_context,
        ))
    }

    #[turbo_tasks::function]
    async fn new_internal(
        path: Option<FileSystemPath>,
        module_options_context: Vc<ModuleOptionsContext>,
        resolve_options_context: Vc<ResolveOptionsContext>,
    ) -> Result<Vc<ModuleOptions>> {
        let ModuleOptionsContext {
            ecmascript:
                EcmascriptOptionsContext {
                    enable_jsx,
                    enable_rust_react_compiler,
                    rust_react_compiler_target,
                    enable_types,
                    ref enable_typescript_transform,
                    ref enable_decorators,
                    ignore_dynamic_requests,
                    import_externals,
                    esm_url_rewrite_behavior,
                    enable_typeof_window_inlining,
                    extra_defines,
                    load_by_url_is_js_only,
                    enable_exports_info_inlining,
                    enable_import_as_bytes,
                    source_map_generation_options: ecmascript_source_map_generation_options,
                    inline_helpers,
                    infer_module_side_effects,
                    cjs_tree_shaking,
                    mangle_export_names,
                    mangle_via_materialized_namespace_object,
                    cjs_scope_hoisting,
                    cross_module_constants,
                    lazy_compilation,
                    ref preset_env_config,
                    ..
                },
            enable_mdx,
            enable_mdx_rs,
            css:
                CssOptionsContext {
                    enable_raw_css,
                    source_map_generation_options: css_source_map_generation_options,
                    ref module_css_condition,
                    lightningcss_features,
                    module_css_debuggable_idents,
                    ..
                },
            ref static_url_tag,
            ref enable_postcss_transform,
            ref enable_webpack_loaders,
            environment,
            ref module_rules,
            execution_context,
            follow_reexports,
            module_fragments_enabled,
            keep_last_successful_parse,
            analyze_mode,
            ..
        } = *module_options_context.await?;

        let module_css_condition = module_css_condition.clone().unwrap_or_else(|| {
            RuleCondition::any(vec![
                RuleCondition::ResourcePathEndsWith(".module.css".to_string()),
                RuleCondition::ContentTypeStartsWith("text/css+module".to_string()),
            ])
        });

        // CSS that its producer has already scoped (e.g. with unique, hashed class names). It is
        // not renamed like a CSS Module, but it is chunked like one. Only the exact content type
        // opts in.
        let isolated_css_condition =
            RuleCondition::ContentTypeEquals("text/css+isolated".to_string());

        // For React Client References, the CSS Module "facade" module lives in the parent (server)
        // module context, but the facade's references should be transitioned to the client (and
        // only then be processed with Webpack/PostCSS).
        //
        // Note that this is not an exhaustive condition for PostCSS/Webpack, but excludes certain
        // cases, so it should be added conjunctively together with CSS Module rule.
        //
        // If module css, then only when (Inner or Analyze or Compose)
        // <=> (not (module css)) or (Inner or Analyzer or Compose)
        //
        // So only if this is not a CSS module, or one of the special reference type constraints.
        let module_css_external_transform_conditions = RuleCondition::Any(vec![
            RuleCondition::not(module_css_condition.clone()),
            RuleCondition::ReferenceType(ReferenceTypeCondition::Css(Some(
                CssReferenceSubType::Inner,
            ))),
            RuleCondition::ReferenceType(ReferenceTypeCondition::Css(Some(
                CssReferenceSubType::Analyze,
            ))),
        ]);

        let mut ecma_preprocess = vec![];
        let mut postprocess = vec![];

        if let Some(options) = enable_rust_react_compiler {
            ecma_preprocess.push(EcmascriptInputTransform::ReactCompilerRust {
                options,
                target: rust_react_compiler_target,
            });
        }

        // Order of transforms is important. e.g. if the React transform occurs before
        // Styled JSX, there won't be JSX nodes for Styled JSX to transform.
        // If a custom plugin requires specific order _before_ core transform kicks in,
        // should use `before_transform_plugins`.
        if let Some(enable_jsx) = enable_jsx {
            let jsx = enable_jsx.await?;

            postprocess.push(EcmascriptInputTransform::React {
                development: jsx.development,
                refresh: jsx.react_refresh,
                import_source: ResolvedVc::cell(jsx.import_source.clone()),
                runtime: ResolvedVc::cell(jsx.runtime.clone()),
            });
        }

        let ecmascript_options = EcmascriptOptions {
            follow_reexports,
            module_fragments_enabled,
            url_rewrite_behavior: esm_url_rewrite_behavior,
            import_externals,
            ignore_dynamic_requests,
            source_map_generation_options: ecmascript_source_map_generation_options,
            keep_last_successful_parse,
            analyze_mode,
            enable_typeof_window_inlining,
            extra_defines,
            load_by_url_is_js_only,
            enable_exports_info_inlining,
            inline_helpers,
            infer_module_side_effects,
            cjs_tree_shaking,
            mangle_export_names,
            mangle_via_materialized_namespace_object,
            cjs_scope_hoisting,
            cross_module_constants,
            lazy_compilation,
            ..Default::default()
        };
        let ecmascript_options_vc = ecmascript_options.resolved_cell();

        if let Some(environment) = environment {
            let env_config = match preset_env_config {
                Some(c) => *c,
                None => PresetEnvConfig::default().resolved_cell(),
            };
            postprocess.push(EcmascriptInputTransform::PresetEnv(environment, env_config));
        }

        let decorators_transform = if let Some(options) = &enable_decorators {
            let options = options.await?;
            options
                .decorators_kind
                .as_ref()
                .map(|kind| EcmascriptInputTransform::Decorators {
                    is_legacy: kind == &DecoratorsKind::Legacy,
                    is_ecma: kind == &DecoratorsKind::Ecma,
                    emit_decorators_metadata: options.emit_decorators_metadata,
                    use_define_for_class_fields: options.use_define_for_class_fields,
                })
        } else {
            None
        };

        // Snapshot before decorators so the TypeScript chain also includes e.g. ReactCompilerRust.
        let extra_preprocess = ecma_preprocess.clone();

        if let Some(decorators_transform) = &decorators_transform {
            // Apply decorators transform for the ModuleType::Ecmascript as well after
            // constructing ts_app_transforms. Ecmascript can have decorators for
            // the cases of 1. using jsconfig, to enable ts-specific runtime
            // decorators (i.e legacy) 2. ecma spec decorators
            //
            // Since typescript transform (`ts_app_transforms`) needs to apply decorators
            // _before_ stripping types, we create ts_app_transforms first in a
            // specific order with typescript, then apply decorators to app_transforms.
            //
            // Append so ReactCompilerRust (needs original source text) runs before decorators.
            ecma_preprocess.push(*decorators_transform);
        }

        let ecma_preprocess = ResolvedVc::cell(ecma_preprocess.into_boxed_slice());
        let main = ResolvedVc::<EcmascriptInputTransforms>::cell(Box::default());
        let postprocess = ResolvedVc::cell(postprocess.into_boxed_slice());
        let empty = ResolvedVc::<EcmascriptInputTransforms>::cell(Box::default());

        let ecmascript_with_mode = |specified_module_type| ModuleType::Ecmascript {
            preprocess: ecma_preprocess,
            main,
            postprocess,
            options: EcmascriptOptions {
                specified_module_type,
                ..ecmascript_options
            }
            .resolved_cell(),
        };
        let esm_module_type = ecmascript_with_mode(SpecifiedModuleType::EcmaScript);
        let cjs_module_type = ecmascript_with_mode(SpecifiedModuleType::CommonJs);

        let mut rules = vec![];

        // In tracing mode, use Raw modules to record file dependencies without generating
        // JavaScript or following references introduced by the source transforms.
        let is_only_tracing = !analyze_mode.is_codegen;

        // Import attribute rules (bytes/text) must come BEFORE config rules.
        // Import attributes have a stronger API contract - they're explicit in the source code
        // and should override any file-pattern-based config rules.
        if enable_import_as_bytes {
            rules.push(ModuleRule::new(
                RuleCondition::ReferenceType(ReferenceTypeCondition::EcmaScriptModules(Some(
                    EcmaScriptModulesReferenceSubType::ImportWithType("bytes".into()),
                ))),
                if is_only_tracing {
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Raw)]
                } else {
                    vec![
                        ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![
                            ResolvedVc::upcast(BytesSourceTransform::new().to_resolved().await?),
                        ])),
                        ModuleRuleEffect::ModuleType(esm_module_type.clone()),
                    ]
                },
            ));
        }

        rules.push(ModuleRule::new(
            RuleCondition::ReferenceType(ReferenceTypeCondition::EcmaScriptModules(Some(
                EcmaScriptModulesReferenceSubType::ImportWithType("text".into()),
            ))),
            if is_only_tracing {
                vec![ModuleRuleEffect::ModuleType(ModuleType::Raw)]
            } else {
                vec![
                    ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![ResolvedVc::upcast(
                        TextSourceTransform::new().to_resolved().await?,
                    )])),
                    ModuleRuleEffect::ModuleType(esm_module_type.clone()),
                ]
            },
        ));

        if let Some(webpack_loaders_options) = enable_webpack_loaders {
            let webpack_loaders_options = webpack_loaders_options.await?;
            let execution_context =
                execution_context.context("execution_context is required for webpack_loaders")?;
            let import_map = webpack_loader_import_map(
                webpack_loaders_options.loader_runner_package,
                webpack_loaders_options.schema_utils_package,
                path.clone(),
            );
            let builtin_conditions = webpack_loaders_options
                .builtin_conditions
                .into_trait_ref()
                .await?;
            for (key, rule) in webpack_loaders_options.rules.await?.iter() {
                let mut rule_conditions = Vec::new();

                // prefer to add the glob condition ahead of the user-defined `condition` field,
                // because we know it's cheap to check
                rule_conditions.push(
                    rule_condition_from_webpack_condition_glob(execution_context, key).await?,
                );

                if let Some(condition) = &rule.condition {
                    rule_conditions.push(
                        rule_condition_from_webpack_condition(
                            execution_context,
                            &*builtin_conditions,
                            condition,
                        )
                        .await?,
                    )
                }

                rule_conditions.push(RuleCondition::not(RuleCondition::ResourceIsVirtualSource));
                rule_conditions.push(module_css_external_transform_conditions.clone());

                let mut all_rule_condition = RuleCondition::All(rule_conditions);
                all_rule_condition.flatten();
                if !matches!(all_rule_condition, RuleCondition::False) {
                    let module_type = rule
                        .module_type
                        .as_ref()
                        .map(|type_str| ConfiguredModuleType::parse(type_str))
                        .transpose()?;

                    let mut effects = Vec::new();

                    // Add source transforms if loaders are specified
                    if !rule.loaders.await?.is_empty() {
                        effects.push(ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![
                            ResolvedVc::upcast(
                                WebpackLoaders::new(
                                    node_evaluate_asset_context(
                                        *execution_context,
                                        Some(import_map),
                                        None,
                                        Layer::new(rcstr!("webpack_loaders")),
                                        false,
                                    ),
                                    *execution_context,
                                    *rule.loaders,
                                    *webpack_loaders_options.target,
                                    webpack_loaders_options.mode.clone(),
                                    rule.rename_as.clone(),
                                    // Every import of a matching file goes through these loaders.
                                    false,
                                    resolve_options_context,
                                    ecmascript_source_map_generation_options.full,
                                    config_tracing_module_context(*execution_context),
                                    webpack_loaders_options.emitted_files_location.map(|l| *l),
                                )
                                .to_resolved()
                                .await?,
                            ),
                        ])));
                    } else if let Some(rename_as) = &rule.rename_as {
                        effects.push(ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![
                            ResolvedVc::upcast(
                                RenameSourceTransform::new(rename_as.clone())
                                    .to_resolved()
                                    .await?,
                            ),
                        ])));
                    }

                    // Add module type if specified
                    if let Some(module_type) = module_type {
                        if let Some(css_url_effect) = module_type.css_url_effect() {
                            // Split the rule into one for CSS `url()` references, which need a
                            // different module type, and one for all other references. The
                            // conditions are mutually exclusive, so loaders still run only once.
                            let css_url_condition = RuleCondition::ReferenceType(
                                ReferenceTypeCondition::Url(Some(UrlReferenceSubType::CssUrl)),
                            );
                            let mut css_url_effects = effects.clone();
                            css_url_effects.push(css_url_effect);
                            rules.push(ModuleRule::new(
                                RuleCondition::all(vec![
                                    all_rule_condition.clone(),
                                    css_url_condition.clone(),
                                ]),
                                css_url_effects,
                            ));
                            all_rule_condition = RuleCondition::all(vec![
                                all_rule_condition,
                                RuleCondition::not(css_url_condition),
                            ]);
                        }
                        effects.extend(
                            module_type
                                .into_effects(
                                    ecma_preprocess,
                                    main,
                                    postprocess,
                                    ecmascript_options_vc,
                                    environment,
                                    css_source_map_generation_options,
                                    lightningcss_features,
                                )
                                .await?,
                        )
                    }

                    if !effects.is_empty() {
                        rules.push(ModuleRule::new(all_rule_condition, effects));
                    }
                }
            }
        }

        rules.extend(module_rules.iter().cloned());

        if enable_mdx || enable_mdx_rs.is_some() {
            let (jsx_runtime, jsx_import_source, development) = if let Some(enable_jsx) = enable_jsx
            {
                let jsx = enable_jsx.await?;
                (
                    jsx.runtime.clone(),
                    jsx.import_source.clone(),
                    jsx.development,
                )
            } else {
                (None, None, false)
            };

            let mdx_options = &*enable_mdx_rs
                .unwrap_or_else(|| MdxTransformOptions::default().resolved_cell())
                .await?;

            let mdx_transform_options = (MdxTransformOptions {
                development: Some(development),
                jsx: Some(false),
                jsx_runtime,
                jsx_import_source,
                ..(mdx_options.clone())
            })
            .cell();

            rules.push(ModuleRule::new(
                RuleCondition::any(vec![
                    RuleCondition::ResourcePathEndsWith(".md".to_string()),
                    RuleCondition::ResourcePathEndsWith(".mdx".to_string()),
                    RuleCondition::ContentTypeStartsWith("text/markdown".to_string()),
                ]),
                vec![ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![
                    ResolvedVc::upcast(
                        MdxTransform::new(mdx_transform_options)
                            .to_resolved()
                            .await?,
                    ),
                ]))],
            ));
        }

        // Rules that apply for certains references
        rules.extend([
            ModuleRule::new(
                RuleCondition::ReferenceType(ReferenceTypeCondition::Url(Some(
                    UrlReferenceSubType::CssUrl,
                ))),
                vec![ModuleRuleEffect::ModuleType(ModuleType::StaticUrlCss {
                    tag: static_url_tag.clone(),
                })],
            ),
            ModuleRule::new(
                RuleCondition::ReferenceType(ReferenceTypeCondition::Url(Some(
                    UrlReferenceSubType::Undefined,
                ))),
                vec![ModuleRuleEffect::ModuleType(ModuleType::StaticUrlJs {
                    tag: static_url_tag.clone(),
                })],
            ),
            ModuleRule::new(
                RuleCondition::ReferenceType(ReferenceTypeCondition::Url(Some(
                    UrlReferenceSubType::EcmaScriptNewUrl,
                ))),
                vec![ModuleRuleEffect::ModuleType(ModuleType::StaticUrlJs {
                    tag: static_url_tag.clone(),
                })],
            ),
            ModuleRule::new(
                RuleCondition::ReferenceType(ReferenceTypeCondition::EcmaScriptModules(Some(
                    EcmaScriptModulesReferenceSubType::ImportWithType("json".into()),
                ))),
                if is_only_tracing {
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Raw)]
                } else {
                    vec![
                        ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![
                            // Use spec-compliant ESM for import attributes
                            ResolvedVc::upcast(JsonSourceTransform::new_esm().to_resolved().await?),
                        ])),
                        ModuleRuleEffect::ModuleType(esm_module_type.clone()),
                    ]
                },
            ),
        ]);

        // Rules that apply based on file extension or content type
        rules.extend([
            ModuleRule::new_all(
                RuleCondition::any(vec![
                    RuleCondition::ResourcePathEndsWith(".json".to_string()),
                    RuleCondition::ContentTypeStartsWith("application/json".to_string()),
                ]),
                if is_only_tracing {
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Raw)]
                } else {
                    vec![
                        ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![
                            // For backcompat with webpack we generate a cjs style export
                            ResolvedVc::upcast(JsonSourceTransform::new_cjs().to_resolved().await?),
                        ])),
                        ModuleRuleEffect::ModuleType(cjs_module_type.clone()),
                    ]
                },
            ),
            ModuleRule::new_all(
                RuleCondition::any(vec![
                    RuleCondition::ResourcePathEndsWith(".js".to_string()),
                    RuleCondition::ResourcePathEndsWith(".jsx".to_string()),
                    RuleCondition::ContentTypeStartsWith("application/javascript".to_string()),
                    RuleCondition::ContentTypeStartsWith("text/javascript".to_string()),
                ]),
                vec![ModuleRuleEffect::ModuleType(ModuleType::Ecmascript {
                    preprocess: ecma_preprocess,
                    main,
                    postprocess,
                    options: ecmascript_options_vc,
                })],
            ),
            ModuleRule::new_all(
                RuleCondition::ResourcePathEndsWith(".mjs".to_string()),
                vec![ModuleRuleEffect::ModuleType(esm_module_type.clone())],
            ),
            ModuleRule::new_all(
                RuleCondition::ResourcePathEndsWith(".cjs".to_string()),
                vec![ModuleRuleEffect::ModuleType(cjs_module_type)],
            ),
            ModuleRule::new(
                RuleCondition::ResourcePathEndsWith(".d.ts".to_string()),
                vec![ModuleRuleEffect::ModuleType(
                    ModuleType::TypescriptDeclaration {
                        preprocess: empty,
                        main: empty,
                        postprocess: empty,
                        options: ecmascript_options_vc,
                    },
                )],
            ),
            ModuleRule::new(
                RuleCondition::any(vec![RuleCondition::ResourcePathEndsWith(
                    ".node".to_string(),
                )]),
                vec![ModuleRuleEffect::ModuleType(ModuleType::NodeAddon)],
            ),
            // WebAssembly
            // In tracing mode these are `Raw` modules: a WebAssembly module is loaded through a
            // generated JS loader that references an embedded runtime helper, which is compiled
            // into the output and has no path on disk, so tracing it would produce a file
            // reference that cannot be resolved to a real file.
            ModuleRule::new(
                RuleCondition::any(vec![
                    RuleCondition::ResourcePathEndsWith(".wasm".to_string()),
                    RuleCondition::ContentTypeStartsWith("application/wasm".to_string()),
                ]),
                if is_only_tracing {
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Raw)]
                } else {
                    vec![ModuleRuleEffect::ModuleType(ModuleType::WebAssembly {
                        source_ty: WebAssemblySourceType::Binary,
                    })]
                },
            ),
            ModuleRule::new(
                RuleCondition::any(vec![RuleCondition::ResourcePathEndsWith(
                    ".wat".to_string(),
                )]),
                if is_only_tracing {
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Raw)]
                } else {
                    vec![ModuleRuleEffect::ModuleType(ModuleType::WebAssembly {
                        source_ty: WebAssemblySourceType::Text,
                    })]
                },
            ),
            ModuleRule::new(
                RuleCondition::any(vec![
                    RuleCondition::ResourcePathEndsWith(".apng".to_string()),
                    RuleCondition::ResourcePathEndsWith(".avif".to_string()),
                    RuleCondition::ResourcePathEndsWith(".gif".to_string()),
                    RuleCondition::ResourcePathEndsWith(".ico".to_string()),
                    RuleCondition::ResourcePathEndsWith(".jpg".to_string()),
                    RuleCondition::ResourcePathEndsWith(".jpeg".to_string()),
                    RuleCondition::ResourcePathEndsWith(".png".to_string()),
                    RuleCondition::ResourcePathEndsWith(".svg".to_string()),
                    RuleCondition::ResourcePathEndsWith(".webp".to_string()),
                    RuleCondition::ResourcePathEndsWith(".woff2".to_string()),
                ]),
                vec![ModuleRuleEffect::ModuleType(ModuleType::StaticUrlJs {
                    tag: static_url_tag.clone(),
                })],
            ),
            ModuleRule::new(
                RuleCondition::all(vec![
                    // Fallback to ecmascript without extension (this is node.js behavior)
                    RuleCondition::ResourcePathHasNoExtension,
                    RuleCondition::ContentTypeEmpty,
                ]),
                vec![ModuleRuleEffect::ModuleType(
                    ModuleType::EcmascriptExtensionless {
                        preprocess: empty,
                        main: empty,
                        postprocess: empty,
                        options: ecmascript_options_vc,
                    },
                )],
            ),
        ]);

        if let Some(options) = enable_typescript_transform {
            let options = options.await?;
            // Prepend extra_preprocess (e.g. ReactCompilerRust) so it runs before decorators and
            // TypeScript.
            let ts_preprocess = ResolvedVc::cell(
                extra_preprocess
                    .into_iter()
                    .chain(decorators_transform)
                    .chain(std::iter::once(EcmascriptInputTransform::TypeScript {
                        use_define_for_class_fields: options.use_define_for_class_fields,
                        verbatim_module_syntax: options.verbatim_module_syntax,
                    }))
                    .collect(),
            );

            rules.extend([
                ModuleRule::new_all(
                    RuleCondition::ResourcePathEndsWith(".ts".to_string()),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Typescript {
                        preprocess: ts_preprocess,
                        main,
                        postprocess,
                        tsx: false,
                        analyze_types: enable_types,
                        options: ecmascript_options_vc,
                    })],
                ),
                ModuleRule::new_all(
                    RuleCondition::ResourcePathEndsWith(".tsx".to_string()),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Typescript {
                        preprocess: ts_preprocess,
                        main,
                        postprocess,
                        tsx: true,
                        analyze_types: enable_types,
                        options: ecmascript_options_vc,
                    })],
                ),
                ModuleRule::new_all(
                    RuleCondition::ResourcePathEndsWith(".mts".to_string()),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Typescript {
                        preprocess: ts_preprocess,
                        main,
                        postprocess,
                        tsx: false,
                        analyze_types: enable_types,
                        options: EcmascriptOptions {
                            specified_module_type: SpecifiedModuleType::EcmaScript,
                            ..ecmascript_options
                        }
                        .resolved_cell(),
                    })],
                ),
                ModuleRule::new_all(
                    RuleCondition::ResourcePathEndsWith(".mtsx".to_string()),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Typescript {
                        preprocess: ts_preprocess,
                        main,
                        postprocess,
                        tsx: true,
                        analyze_types: enable_types,
                        options: EcmascriptOptions {
                            specified_module_type: SpecifiedModuleType::EcmaScript,
                            ..ecmascript_options
                        }
                        .resolved_cell(),
                    })],
                ),
                ModuleRule::new_all(
                    RuleCondition::ResourcePathEndsWith(".cts".to_string()),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Typescript {
                        preprocess: ts_preprocess,
                        main,
                        postprocess,
                        tsx: false,
                        analyze_types: enable_types,
                        options: EcmascriptOptions {
                            specified_module_type: SpecifiedModuleType::CommonJs,
                            ..ecmascript_options
                        }
                        .resolved_cell(),
                    })],
                ),
                ModuleRule::new_all(
                    RuleCondition::ResourcePathEndsWith(".ctsx".to_string()),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Typescript {
                        preprocess: ts_preprocess,
                        main,
                        postprocess,
                        tsx: true,
                        analyze_types: enable_types,
                        options: EcmascriptOptions {
                            specified_module_type: SpecifiedModuleType::CommonJs,
                            ..ecmascript_options
                        }
                        .resolved_cell(),
                    })],
                ),
            ]);
        }

        if enable_raw_css {
            rules.extend([
                ModuleRule::new(
                    module_css_condition.clone(),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Css {
                        ty: CssModuleType::Module,
                        source_map_generation_options: css_source_map_generation_options,
                        environment,
                        lightningcss_features,
                        module_css_debuggable_idents,
                    })],
                ),
                ModuleRule::new(
                    isolated_css_condition.clone(),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Css {
                        ty: CssModuleType::Isolated,
                        source_map_generation_options: css_source_map_generation_options,
                        environment,
                        lightningcss_features,
                        module_css_debuggable_idents,
                    })],
                ),
                ModuleRule::new(
                    RuleCondition::any(vec![
                        RuleCondition::ResourcePathEndsWith(".css".to_string()),
                        RuleCondition::ContentTypeStartsWith("text/css".to_string()),
                    ]),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Css {
                        ty: CssModuleType::Default,
                        source_map_generation_options: css_source_map_generation_options,
                        environment,
                        lightningcss_features,
                        module_css_debuggable_idents,
                    })],
                ),
            ]);
        } else {
            if let Some(options) = enable_postcss_transform {
                let options = options.await?;
                let execution_context = execution_context
                    .context("execution_context is required for the postcss_transform")?;

                let import_map = if let Some(postcss_package) = options.postcss_package {
                    package_import_map_from_import_mapping(rcstr!("postcss"), *postcss_package)
                } else {
                    package_import_map_from_context(
                        rcstr!("postcss"),
                        path.clone()
                            .context("need_path in ModuleOptions::new is incorrect")?,
                    )
                };

                rules.push(ModuleRule::new(
                    RuleCondition::All(vec![
                        RuleCondition::Any(vec![
                            // Both CSS and CSS Modules
                            RuleCondition::ResourcePathEndsWith(".css".to_string()),
                            RuleCondition::ContentTypeStartsWith("text/css".to_string()),
                            module_css_condition.clone(),
                        ]),
                        module_css_external_transform_conditions.clone(),
                    ]),
                    vec![ModuleRuleEffect::SourceTransforms(ResolvedVc::cell(vec![
                        ResolvedVc::upcast(
                            PostCssTransform::new(
                                node_evaluate_asset_context(
                                    *execution_context,
                                    Some(import_map),
                                    None,
                                    Layer::new(rcstr!("postcss")),
                                    true,
                                ),
                                config_tracing_module_context(*execution_context),
                                *execution_context,
                                options.config_location,
                                css_source_map_generation_options.full,
                                options.emitted_files_location.map(|l| *l),
                            )
                            .to_resolved()
                            .await?,
                        ),
                    ]))],
                ));
            }

            rules.extend([
                ModuleRule::new(
                    RuleCondition::all(vec![
                        module_css_condition.clone(),
                        // Create a normal CSS asset if `@import`ed from CSS already.
                        RuleCondition::ReferenceType(ReferenceTypeCondition::Css(Some(
                            CssReferenceSubType::AtImport(None),
                        ))),
                    ]),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Css {
                        ty: CssModuleType::Module,
                        source_map_generation_options: css_source_map_generation_options,
                        environment,
                        lightningcss_features,
                        module_css_debuggable_idents,
                    })],
                ),
                // Ecmascript CSS Modules referencing the actual CSS module to include it
                ModuleRule::new(
                    RuleCondition::all(vec![
                        module_css_condition.clone(),
                        RuleCondition::ReferenceType(ReferenceTypeCondition::Css(Some(
                            CssReferenceSubType::Inner,
                        ))),
                    ]),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Css {
                        ty: CssModuleType::Module,
                        source_map_generation_options: css_source_map_generation_options,
                        environment,
                        lightningcss_features,
                        module_css_debuggable_idents,
                    })],
                ),
                // Ecmascript CSS Modules referencing the actual CSS module to list the classes
                ModuleRule::new(
                    RuleCondition::all(vec![
                        module_css_condition.clone(),
                        RuleCondition::ReferenceType(ReferenceTypeCondition::Css(Some(
                            CssReferenceSubType::Analyze,
                        ))),
                    ]),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Css {
                        ty: CssModuleType::Module,
                        source_map_generation_options: css_source_map_generation_options,
                        environment,
                        lightningcss_features,
                        module_css_debuggable_idents,
                    })],
                ),
                ModuleRule::new(
                    RuleCondition::all(vec![module_css_condition.clone()]),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::CssModule {
                        source_map_generation_options: css_source_map_generation_options,
                    })],
                ),
                ModuleRule::new_all(
                    isolated_css_condition,
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Css {
                        ty: CssModuleType::Isolated,
                        source_map_generation_options: css_source_map_generation_options,
                        environment,
                        lightningcss_features,
                        module_css_debuggable_idents,
                    })],
                ),
                ModuleRule::new_all(
                    RuleCondition::Any(vec![
                        RuleCondition::ResourcePathEndsWith(".css".to_string()),
                        RuleCondition::ContentTypeStartsWith("text/css".to_string()),
                    ]),
                    vec![ModuleRuleEffect::ModuleType(ModuleType::Css {
                        ty: CssModuleType::Default,
                        source_map_generation_options: css_source_map_generation_options,
                        environment,
                        lightningcss_features,
                        module_css_debuggable_idents,
                    })],
                ),
            ]);
        }

        Ok(ModuleOptions::cell(ModuleOptions {
            rules,
            ecmascript_options: ecmascript_options_vc,
            esm_module_type: esm_module_type.resolved_cell(),
        }))
    }
}

#[cfg(test)]
mod webpack_loader_import_map_tests {
    use anyhow::Result;
    use turbo_rcstr::rcstr;
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
    use turbo_tasks_fs::{FileSystem, VirtualFileSystem};
    use turbopack_core::resolve::{ExternalTraced, ExternalType, options::ImportMapping};

    use super::webpack_loader_import_map;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_webpack_loader_import_map_ignores_unused_context_path() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async {
            #[turbo_tasks::function(operation, root)]
            async fn check_import_map_dedup() -> Result<()> {
                let fs = VirtualFileSystem::new();
                let path = fs.root().owned().await?;

                let loader_runner = ImportMapping::External(
                    Some(rcstr!("loader-runner")),
                    ExternalType::CommonJs,
                    ExternalTraced::Untraced,
                )
                .resolved_cell();
                let schema_utils = ImportMapping::External(
                    Some(rcstr!("schema-utils")),
                    ExternalType::CommonJs,
                    ExternalTraced::Untraced,
                )
                .resolved_cell();

                let without_path =
                    webpack_loader_import_map(Some(loader_runner), Some(schema_utils), None)
                        .to_resolved()
                        .await?;
                let with_path =
                    webpack_loader_import_map(Some(loader_runner), Some(schema_utils), Some(path))
                        .to_resolved()
                        .await?;

                assert_eq!(without_path, with_path);
                Ok(())
            }

            check_import_map_dedup().read_strongly_consistent().await?;
            Ok(())
        })
        .await
        .unwrap();
    }
}
