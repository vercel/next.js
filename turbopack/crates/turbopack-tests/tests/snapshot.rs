#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this
#![cfg(test)]

mod util;

use std::{collections::VecDeque, fs, fs::canonicalize, io, path::PathBuf};

use anyhow::{Context, Result, bail};
use rustc_hash::FxHashMap;
use serde::Deserialize;
use serde_json::json;
use smallvec::{SmallVec, smallvec};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    Effects, OperationVc, ResolvedVc, TurboTasks, Vc, read_strongly_consistent_and_apply_effects,
    take_effects, turbofmt,
};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_env::DotenvProcessEnv;
use turbo_tasks_fs::{
    DiskFileSystem, FileSystem, FileSystemPath, json::parse_json_with_source_context,
};
use turbo_unix_path::sys_to_unix;
use turbopack::{
    ModuleAssetContext,
    module_options::{
        CssOptionsContext, EcmascriptOptionsContext, JsxTransformOptions, ModuleOptionsContext,
        ModuleRule, ModuleRuleEffect, RuleCondition, TypescriptTransformOptions,
    },
};
use turbopack_browser::{BrowserChunkingContext, ecmascript::EcmascriptBrowserChunk};
use turbopack_core::{
    asset::{Asset, AssetContent},
    chunk::{
        ChunkingConfig, ChunkingContext, ChunkingContextExt, EmitOption, EvaluatableAsset,
        EvaluatableAssetExt, SourceMapSourceType, availability_info::AvailabilityInfo,
    },
    compile_time_defines,
    compile_time_info::{
        CompileTimeDefineValue, CompileTimeInfo, DefinableNameSegment, FreeVarReference,
    },
    condition::ContextCondition,
    context::AssetContext,
    environment::{BrowserEnvironment, Environment, ExecutionEnvironment, NodeJsEnvironment},
    file_source::FileSource,
    free_var_references,
    ident::Layer,
    issue::{CollectibleIssuesExt, IssueFilter, IssueSeverity},
    module::Module,
    module_graph::{
        GraphEntries, ModuleGraph, ModuleGraphOptions, SingleModuleGraph,
        binding_usage_info::compute_binding_usage_info,
        chunk_group_info::{ChunkGroupEntry, ChunkGroupKey, EntryHeuristics},
    },
    output::{OutputAsset, OutputAssets, OutputAssetsReference, OutputAssetsWithReferenced},
    reference_type::{EntryReferenceSubType, ReferenceType, ReferenceTypeCondition},
    source_map::{SourceMapAsset, SourceMapGenerationOptions},
};
use turbopack_css::emit_options::CssEmitOptions;
use turbopack_ecmascript::{
    AnalyzeMode, CustomTransformer, EcmascriptInputTransform, TransformPlugin,
    chunk::EcmascriptChunkType,
    emit_options::EcmascriptEmitOptions,
    transform::{ReactCompilerCompilationMode, ReactCompilerTransformOptions},
};
use turbopack_ecmascript_plugins::transform::{
    emotion::{EmotionTransformConfig, EmotionTransformer},
    styled_components::{StyledComponentsTransformConfig, StyledComponentsTransformer},
};
use turbopack_ecmascript_runtime::RuntimeType;
use turbopack_env::ProcessEnvAsset;
use turbopack_nodejs::{EcmascriptBuildNodeChunk, NodeJsChunkingContext};
use turbopack_resolve::resolve_options_context::ResolveOptionsContext;
use turbopack_test_utils::snapshot::{UPDATE, diff, expected, matches_expected, snapshot_issues};

use crate::util::REPO_ROOT;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnapshotOptions {
    #[serde(default = "default_browserslist")]
    browserslist: String,
    #[serde(default = "default_entry")]
    entry: String,
    #[serde(default)]
    minify_mode: MinifyMode,
    #[serde(default)]
    runtime: Runtime,
    #[serde(default = "default_runtime_type")]
    runtime_type: RuntimeType,
    #[serde(default)]
    environment: SnapshotEnvironment,
    #[serde(default)]
    follow_reexports: bool,
    #[serde(default)]
    module_fragments_enabled: bool,
    #[serde(default)]
    remove_unused_imports: bool,
    #[serde(default)]
    remove_unused_exports: bool,
    #[serde(default)]
    cjs_tree_shaking: bool,
    #[serde(default)]
    mangle_export_names: bool,
    #[serde(default)]
    cjs_scope_hoisting: bool,
    #[serde(default)]
    cross_module_constants: bool,
    #[serde(default)]
    scope_hoisting: bool,
    #[serde(default)]
    shared_runtime: bool,
    #[serde(default)]
    production_chunking: bool,
    #[serde(default)]
    single_chunk: bool,
    #[serde(default)]
    enable_debug_ids: bool,
    #[serde(default)]
    source_map_source_type: SourceMapSourceType,
    #[serde(default = "default_chunk_loading_global")]
    chunk_loading_global: String,
    #[serde(default)]
    enable_rust_react_compiler: bool,
    /// Also generate shallow source maps, without emitting them (as for an analysis of the
    /// output). The emitted output must not change, see
    /// [`generating_shallow_source_maps_doesnt_change_the_output`].
    #[serde(default)]
    generate_shallow_source_maps: bool,
    /// With [`SnapshotOptions::generate_shallow_source_maps`], whether the shallow maps include
    /// `sourcesContent` (then they're identical to the full ones, so both share one map).
    #[serde(default)]
    shallow_sources_content: bool,
}

#[derive(Debug, Deserialize, Default)]
enum Runtime {
    #[default]
    Browser,
    NodeJs,
}

/// Minification mode for snapshot tests.
#[derive(Debug, Deserialize, Default)]
enum MinifyMode {
    /// No minification (default).
    #[default]
    #[serde(rename = "NoMinify")]
    None,
    /// Minify with optimal-size mangling (char-freq enabled).
    OptimalSize,
    /// Minify with deterministic mangling.
    Deterministic,
    /// Minify without mangling (compress only).
    NoMangle,
}

impl MinifyMode {
    /// Returns JS and CSS minification emit options for this mode.
    /// Returns an empty vec for `MinifyMode::None`.
    fn emit_options(&self) -> SmallVec<[ResolvedVc<Box<dyn EmitOption>>; 2]> {
        match self {
            MinifyMode::None => SmallVec::new(),
            mode => {
                let ecma_opts = match mode {
                    MinifyMode::OptimalSize => EcmascriptEmitOptions::builder()
                        .preset_minify_optimal_size()
                        .build(),
                    MinifyMode::Deterministic => EcmascriptEmitOptions::builder()
                        .preset_minify_deterministic()
                        .build(),
                    MinifyMode::NoMangle => EcmascriptEmitOptions::builder()
                        .preset_minify_no_mangle()
                        .build(),
                    MinifyMode::None => unreachable!(),
                };
                let css_opts = CssEmitOptions::builder().preset_minify().build();
                smallvec![
                    ResolvedVc::upcast(ecma_opts.resolved_cell()),
                    ResolvedVc::upcast(css_opts.resolved_cell()),
                ]
            }
        }
    }
}

#[derive(Debug, Deserialize, Default)]
enum SnapshotEnvironment {
    #[default]
    Browser,
    NodeJs,
}

impl Default for SnapshotOptions {
    fn default() -> Self {
        SnapshotOptions {
            browserslist: default_browserslist(),
            entry: default_entry(),
            minify_mode: MinifyMode::default(),
            runtime: Default::default(),
            runtime_type: default_runtime_type(),
            environment: Default::default(),
            follow_reexports: false,
            module_fragments_enabled: false,
            remove_unused_imports: false,
            remove_unused_exports: false,
            cjs_tree_shaking: false,
            mangle_export_names: false,
            cjs_scope_hoisting: false,
            cross_module_constants: false,
            scope_hoisting: false,
            shared_runtime: false,
            production_chunking: false,
            single_chunk: false,
            enable_debug_ids: false,
            source_map_source_type: SourceMapSourceType::default(),
            chunk_loading_global: default_chunk_loading_global(),
            enable_rust_react_compiler: false,
            generate_shallow_source_maps: false,
            shallow_sources_content: false,
        }
    }
}

fn default_browserslist() -> String {
    // Use a specific version to avoid churn in transform over time as the
    // preset_env crate data changes
    "Chrome 102".to_owned()
}

fn default_entry() -> String {
    "input/index.js".to_owned()
}

fn default_runtime_type() -> RuntimeType {
    // We don't want all snapshot tests to also include the runtime every time,
    // as this would be a lot of extra noise whenever we make a single change to
    // the runtime. Instead, we only include the runtime in snapshots that
    // specifically request it via "runtime": "Default".
    RuntimeType::Dummy
}

fn default_chunk_loading_global() -> String {
    "TURBOPACK".to_owned()
}

fn is_empty_dir_tree(dir_entries: impl IntoIterator<Item = io::Result<fs::DirEntry>>) -> bool {
    for entry in dir_entries.into_iter() {
        let entry = entry.unwrap();
        if !entry.file_type().unwrap().is_dir()
            || !is_empty_dir_tree(fs::read_dir(entry.path()).unwrap())
        {
            return false;
        }
    }
    true
}

// Match each fixture's `input` directory rather than a specific entry file, so that fixtures
// configuring a custom `entry` in `options.json` are discovered too.
#[testing::fixture("tests/snapshot/*/*/input", exclude("node_modules"))]
fn test(resource: PathBuf) {
    let resource = resource.parent().unwrap().to_path_buf();
    let resource = canonicalize(resource).unwrap();

    let mut has_output_dir = false;
    let contents = fs::read_dir(&resource)
        .unwrap()
        .filter(|entry| {
            if entry.as_ref().unwrap().file_name() == "output" {
                has_output_dir = true;
                false
            } else {
                true
            }
        })
        .collect::<Vec<_>>();
    if is_empty_dir_tree(contents) {
        // a directory without input or config is invalid
        if *UPDATE {
            fs::remove_dir_all(&resource).unwrap();
        } else if has_output_dir {
            let output_dir = resource.join("output");
            if !is_empty_dir_tree(fs::read_dir(output_dir).unwrap()) {
                panic!("{resource:?} contains a non-empty output directory, but no input files");
            }
        }
        return;
    }

    // Separating this into a different function fixes my IDE's types for some
    // reason...
    run(resource).unwrap();
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn run(resource: PathBuf) -> Result<()> {
    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions {
            storage_mode: None,
            // Enable dependency tracking when we are running under UPDATE=1 to ensure file writes
            // don't crash the test.
            dependency_tracking: *UPDATE,
            ..Default::default()
        },
        noop_backing_storage(),
    ));
    tt.run_once(async move {
        #[turbo_tasks::function(operation, root)]
        async fn inner_operation(resource: RcStr) -> Result<Vc<()>> {
            let out_op = run_test_operation(resource);
            let out_vc = out_op
                .resolve()
                .strongly_consistent()
                .await?
                .owned()
                .await?;

            let plain_issues = out_op
                .peek_issues()
                .get_plain_issues(&IssueFilter::everything())
                .await?;

            snapshot_issues(plain_issues, out_vc.join("issues")?, &REPO_ROOT)
                .await
                .context("Unable to handle issues")?;
            Ok(Vc::cell(()))
        }

        #[turbo_tasks::function(operation, root)]
        async fn extract_effects(op: OperationVc<()>) -> Result<Vc<Effects>> {
            let _ = op.resolve().strongly_consistent().await?;
            Ok(take_effects(op).await?.cell())
        }

        read_strongly_consistent_and_apply_effects(
            extract_effects(inner_operation(resource.to_str().unwrap().into())),
            |e| e,
        )
        .await?;

        Ok(())
    })
    .await?;

    Ok(())
}

#[turbo_tasks::function(operation, root)]
async fn run_test_operation(resource: RcStr) -> Result<Vc<FileSystemPath>> {
    let test_path = canonicalize(&resource)?;
    assert!(test_path.exists(), "{resource} does not exist");
    assert!(
        test_path.is_dir(),
        "{} is not a directory. Snapshot tests must be directories.",
        test_path.to_str().unwrap()
    );

    let options_file = fs::read_to_string(test_path.join("options.json"));
    let options = match options_file {
        Err(_) => SnapshotOptions::default(),
        Ok(options_str) => parse_json_with_source_context(&options_str).unwrap(),
    };
    let project_fs = DiskFileSystem::new(rcstr!("project"), Vc::cell(REPO_ROOT.clone()));
    let project_root = project_fs.root().owned().await?;

    let relative_path = test_path.strip_prefix(&*REPO_ROOT)?;
    let relative_path = RcStr::from(sys_to_unix(relative_path.to_str().unwrap()));
    let project_path = project_root.join(&relative_path)?;

    let project_path_to_project_root = project_path
        .get_relative_path_to(&project_root)
        .context("Project path is in root path")?;

    let entry_asset = project_path.join(&options.entry)?;

    let env = Environment::new(match options.environment {
        SnapshotEnvironment::Browser => {
            ExecutionEnvironment::Browser(
                // TODO: load more from options.json
                BrowserEnvironment {
                    dom: true,
                    web_worker: false,
                    service_worker: false,
                    browserslist_query: options.browserslist.into(),
                }
                .resolved_cell(),
            )
        }
        SnapshotEnvironment::NodeJs => {
            ExecutionEnvironment::NodeJsBuildTime(
                // TODO: load more from options.json
                NodeJsEnvironment::default().resolved_cell(),
            )
        }
    })
    .to_resolved()
    .await?;

    let mut defines = compile_time_defines!(
        process.turbopack = true,
        process.env.TURBOPACK = "1",
        process.env.NODE_ENV = "development",
        DEFINED_VALUE = "value",
        DEFINED_TRUE = true,
        DEFINED_NULL = json!(null),
        DEFINED_INT = json!(1),
        DEFINED_FLOAT = json!(0.01),
        DEFINED_ARRAY = json!([ false, 0, "1", { "v": "v" }, null ]),
        A.VERY.LONG.DEFINED.VALUE = json!({ "test": true }),
    );

    defines.0.insert(
        vec![DefinableNameSegment::from("DEFINED_EVALUATE")],
        CompileTimeDefineValue::Evaluate("1 + 1".into()),
    );

    defines.0.insert(
        vec![DefinableNameSegment::from("DEFINED_EVALUATE_NESTED")],
        CompileTimeDefineValue::Array(vec![
            CompileTimeDefineValue::Bool(true),
            CompileTimeDefineValue::Undefined,
            CompileTimeDefineValue::Evaluate("() => 1".into()),
        ]),
    );

    let compile_time_info = CompileTimeInfo::builder(env)
        .defines(defines.clone().resolved_cell())
        .free_var_references(
            free_var_references!(
                ..defines.into_iter(),
                WARNED_VALUE = FreeVarReference::ReportUsage {
                    severity: IssueSeverity::Warning,
                    message: rcstr!("WARNED_VALUE is deprecated, use REPLACEMENT_VALUE instead"),
                    inner: Some(Box::new(FreeVarReference::Value(
                        CompileTimeDefineValue::String(rcstr!("replacement"))
                    ))),
                },
            )
            .resolved_cell(),
        )
        .cell()
        .await?;

    let conditions = RuleCondition::All(vec![
        RuleCondition::not(RuleCondition::ReferenceType(ReferenceTypeCondition::Url(
            None,
        ))),
        RuleCondition::any(vec![
            RuleCondition::ResourcePathEndsWith(".js".into()),
            RuleCondition::ResourcePathEndsWith(".jsx".into()),
            RuleCondition::ResourcePathEndsWith(".ts".into()),
            RuleCondition::ResourcePathEndsWith(".tsx".into()),
        ]),
    ]);

    let module_rules = ModuleRule::new(
        conditions,
        vec![ModuleRuleEffect::ExtendEcmascriptTransforms {
            preprocess: ResolvedVc::cell(Box::default()),
            main: ResolvedVc::cell(
                vec![
                    EcmascriptInputTransform::Plugin(
                        emotion_transform_plugin().to_resolved().await?,
                    ),
                    EcmascriptInputTransform::Plugin(
                        styled_components_transform_plugin().to_resolved().await?,
                    ),
                ]
                .into_boxed_slice(),
            ),
            postprocess: ResolvedVc::cell(Box::default()),
        }],
    );
    let source_map_generation_options = SourceMapGenerationOptions {
        shallow: options.generate_shallow_source_maps,
        shallow_sources_content: options.generate_shallow_source_maps
            && options.shallow_sources_content,
        ..Default::default()
    };
    let asset_context: Vc<Box<dyn AssetContext>> = Vc::upcast(ModuleAssetContext::new(
        Default::default(),
        compile_time_info,
        ModuleOptionsContext {
            ecmascript: EcmascriptOptionsContext {
                source_map_generation_options,
                enable_typescript_transform: Some(
                    TypescriptTransformOptions::default().resolved_cell(),
                ),
                enable_import_as_bytes: true,
                enable_jsx: Some(JsxTransformOptions::resolved_cell(JsxTransformOptions {
                    development: true,
                    ..Default::default()
                })),
                ignore_dynamic_requests: true,
                infer_module_side_effects: true,
                cjs_tree_shaking: options.cjs_tree_shaking,
                mangle_export_names: options.mangle_export_names,
                cjs_scope_hoisting: options.cjs_scope_hoisting,
                cross_module_constants: options.cross_module_constants,
                enable_exports_info_inlining: true,
                enable_rust_react_compiler: options.enable_rust_react_compiler.then_some(
                    ReactCompilerTransformOptions {
                        compilation_mode: ReactCompilerCompilationMode::Infer,
                        ..Default::default()
                    },
                ),
                ..Default::default()
            },
            environment: Some(env),
            rules: vec![(
                ContextCondition::InNodeModules,
                ModuleOptionsContext {
                    ecmascript: EcmascriptOptionsContext {
                        source_map_generation_options,
                        ..Default::default()
                    },
                    css: CssOptionsContext {
                        source_map_generation_options,
                        ..Default::default()
                    },
                    environment: Some(env),
                    follow_reexports: options.follow_reexports,
                    module_fragments_enabled: options.module_fragments_enabled,
                    analyze_mode: AnalyzeMode::code_generation_and_tracing(),
                    ..Default::default()
                }
                .resolved_cell(),
            )],
            module_rules: vec![module_rules],
            css: CssOptionsContext {
                source_map_generation_options,
                ..Default::default()
            },
            follow_reexports: options.follow_reexports,
            module_fragments_enabled: options.module_fragments_enabled,
            analyze_mode: AnalyzeMode::code_generation_and_tracing(),
            ..Default::default()
        }
        .cell(),
        ResolveOptionsContext {
            enable_typescript: true,
            enable_react: true,
            enable_node_modules: Some(project_root.clone()),
            custom_conditions: vec![rcstr!("development")],
            rules: vec![(
                ContextCondition::InNodeModules,
                ResolveOptionsContext {
                    enable_node_modules: Some(project_root.clone()),
                    custom_conditions: vec![rcstr!("development")],
                    ..Default::default()
                }
                .resolved_cell(),
            )],
            ..Default::default()
        }
        .cell(),
        Layer::new(rcstr!("test")),
    ));

    let entry_module = asset_context
        .process(
            Vc::upcast(FileSource::new(entry_asset)),
            ReferenceType::Entry(EntryReferenceSubType::default()),
        )
        .module()
        .to_resolved()
        .await?;

    let entry_modules: Vec<ResolvedVc<Box<dyn Module>>> =
        maybe_load_env(asset_context, project_path.clone())
            .await?
            .into_iter()
            .map(ResolvedVc::upcast)
            .chain(std::iter::once(entry_module))
            .collect();

    let single_graph = SingleModuleGraph::new_with_entries(
        GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
            modules: entry_modules.clone(),
            heuristics: EntryHeuristics::default(),
        }])
        .resolved_cell(),
        ModuleGraphOptions {
            include_binding_usage: true,
            // `compute_side_effect_free_module_info` (run below via `compute_binding_usage_info`
            // when removing unused imports) reads `side_effects` from the graph node.
            include_side_effects: options.remove_unused_imports,
            // Module merging (driven by `scope_hoisting` in the chunking context below) reads
            // `is_mergeable` from the graph node and bails if absent.
            include_mergeable: options.scope_hoisting,
            ..Default::default()
        },
    );
    let mut module_graph = ModuleGraph::from_graphs(vec![single_graph], None);

    let binding_usage = if options.remove_unused_imports || options.remove_unused_exports {
        Some(compute_binding_usage_info(
            module_graph,
            options.remove_unused_imports,
            /* drop_unused_module_data */ false,
        ))
    } else {
        None
    };
    if options.remove_unused_imports
        && let Some(binding_usage) = binding_usage
    {
        module_graph = ModuleGraph::from_graphs(vec![single_graph], Some(binding_usage));
    }
    let module_graph = module_graph.connect();

    let chunk_root_path = project_path.join("output")?;
    let static_root_path = project_path.join("static")?;
    let expected_paths = expected(chunk_root_path.clone())
        .await?
        .union(&expected(static_root_path.clone()).await?)
        .cloned()
        .collect();

    let chunking_context: Vc<Box<dyn ChunkingContext>> = match options.runtime {
        Runtime::Browser => {
            let mut builder = BrowserChunkingContext::builder(
                project_root,
                project_path.clone(),
                project_path_to_project_root,
                project_path.clone(),
                chunk_root_path.clone(),
                static_root_path.clone(),
                env,
                options.runtime_type,
            )
            .module_merging(options.scope_hoisting)
            .shared_runtime(options.shared_runtime)
            .export_usage(if options.remove_unused_exports {
                Some(binding_usage.unwrap().connect().to_resolved().await?)
            } else {
                None
            })
            .debug_ids(options.enable_debug_ids)
            .source_map_source_type(options.source_map_source_type)
            .chunk_loading_global(options.chunk_loading_global.into())
            .emit_options(options.minify_mode.emit_options());

            if options.generate_shallow_source_maps {
                builder = builder.source_map_generation_options(source_map_generation_options);
            }

            if options.single_chunk {
                builder = builder.single_chunk().await?;
            }

            if options.remove_unused_imports {
                builder = builder.unused_references(
                    binding_usage
                        .unwrap()
                        .connect()
                        .unused_references()
                        .to_resolved()
                        .await?,
                );
            }

            if options.production_chunking {
                builder = builder
                    .chunking_config(
                        Vc::<EcmascriptChunkType>::default().to_resolved().await?,
                        ChunkingConfig {
                            min_chunk_size: 2_000,
                            max_chunk_count_per_group: 40,
                            max_merge_chunk_size: 200_000,
                            ..Default::default()
                        },
                    )
                    .nested_async_availability(true);
            }
            Vc::upcast(builder.build())
        }
        Runtime::NodeJs => {
            let mut builder = NodeJsChunkingContext::builder(
                project_root,
                project_path.clone(),
                project_path_to_project_root,
                project_path.clone(),
                chunk_root_path.clone(),
                static_root_path.clone(),
                env,
                options.runtime_type,
            )
            .module_merging(options.scope_hoisting)
            .export_usage(if options.remove_unused_exports {
                Some(binding_usage.unwrap().connect().to_resolved().await?)
            } else {
                None
            })
            .debug_ids(options.enable_debug_ids)
            .source_map_source_type(options.source_map_source_type)
            .emit_options(options.minify_mode.emit_options());

            if options.generate_shallow_source_maps {
                builder = builder.source_map_generation_options(source_map_generation_options);
            }

            if options.remove_unused_imports {
                builder = builder.unused_references(
                    binding_usage
                        .unwrap()
                        .connect()
                        .unused_references()
                        .to_resolved()
                        .await?,
                );
            }

            if options.production_chunking {
                builder = builder
                    .chunking_config(
                        Vc::<EcmascriptChunkType>::default().to_resolved().await?,
                        ChunkingConfig {
                            min_chunk_size: 2_000,
                            max_chunk_count_per_group: 40,
                            max_merge_chunk_size: 200_000,
                            ..Default::default()
                        },
                    )
                    .nested_async_availability(true);
            }
            Vc::upcast(builder.build())
        }
    };

    // TODO: Load runtime entries from snapshots
    let chunks = match options.runtime {
        Runtime::Browser if options.single_chunk => OutputAssetsWithReferenced {
            assets: ResolvedVc::cell(vec![
                chunking_context
                    .entry_chunk_group(
                        // `expected` expects a completely flat output directory.
                        chunk_root_path
                            .join(entry_module.ident().await?.path.file_stem().unwrap())?
                            .with_extension("entry.js"),
                        ChunkGroupKey::Entry(entry_modules),
                        module_graph,
                        OutputAssets::empty(),
                        OutputAssets::empty(),
                        AvailabilityInfo::root(),
                    )
                    .await?
                    .asset,
            ]),
            referenced_assets: ResolvedVc::cell(vec![]),
            references: ResolvedVc::cell(vec![]),
        }
        .cell(),
        Runtime::Browser => chunking_context.evaluated_chunk_group_assets(
            entry_module.ident(),
            ChunkGroupKey::Entry(entry_modules.into_iter().collect()),
            module_graph,
            OutputAssets::empty(),
            AvailabilityInfo::root(),
        ),
        Runtime::NodeJs => {
            OutputAssetsWithReferenced {
                assets: ResolvedVc::cell(vec![
                    chunking_context
                        .entry_chunk_group(
                            // `expected` expects a completely flat output directory.
                            chunk_root_path
                                .join(entry_module.ident().await?.path.file_stem().unwrap())?
                                .with_extension("entry.js"),
                            ChunkGroupKey::Entry(entry_modules),
                            module_graph,
                            OutputAssets::empty(),
                            OutputAssets::empty(),
                            AvailabilityInfo::root(),
                        )
                        .await?
                        .asset,
                ]),
                referenced_assets: ResolvedVc::cell(vec![]),
                references: ResolvedVc::cell(vec![]),
            }
            .cell()
        }
    };

    let mut seen = FxHashMap::default();
    let mut queue: VecDeque<_> = chunks.expand_all_assets().await?.iter().copied().collect();

    let output_path = project_path.clone();
    while let Some(asset) = queue.pop_front() {
        if let Err(error) = walk_asset(asset, &output_path, &mut seen, &mut queue).await {
            // ast-grep-ignore: no-context-turbofmt
            return Err(error.context(turbofmt!("Failed to walk asset {}", asset.path()).await?));
        }
    }

    matches_expected(expected_paths, seen.into_keys().collect())
        .await
        .context("Actual assets doesn't match with expected assets")?;

    Ok(project_path.cell())
}

async fn walk_asset(
    asset: ResolvedVc<Box<dyn OutputAsset>>,
    output_path: &FileSystemPath,
    seen: &mut FxHashMap<FileSystemPath, ResolvedVc<Box<dyn OutputAsset>>>,
    queue: &mut VecDeque<ResolvedVc<Box<dyn OutputAsset>>>,
) -> Result<()> {
    let path = asset.path().owned().await?;

    if let Some(&first) = seen.get(&path) {
        // Two different assets may share a path only if they have the same content. Otherwise
        // whichever is written last wins, and the output depends on emit order.
        if first != asset && !same_content(first, asset).await? {
            bail!(
                "same output path emitted with different content: {}",
                path.path
            );
        }
        return Ok(());
    }
    seen.insert(path.clone(), asset);

    if path.is_inside_ref(output_path) {
        // Only consider assets that should be written to disk.
        diff(path.clone(), asset.content()).await?;
    }

    let references = asset.references().all_assets().await?;
    check_chunk_source_maps_are_composed(asset, &references).await?;
    queue.extend(references.iter().copied());

    Ok(())
}

/// The source maps of browser and Node.js output chunks are composed from their items' map cells,
/// so emitting them persists references to those cells instead of a copy of the map.
async fn check_chunk_source_maps_are_composed(
    asset: ResolvedVc<Box<dyn OutputAsset>>,
    references: &[ResolvedVc<Box<dyn OutputAsset>>],
) -> Result<()> {
    if ResolvedVc::try_downcast_type::<EcmascriptBrowserChunk>(asset).is_none()
        && ResolvedVc::try_downcast_type::<EcmascriptBuildNodeChunk>(asset).is_none()
    {
        return Ok(());
    }
    for &reference in references {
        if ResolvedVc::try_downcast_type::<SourceMapAsset>(reference).is_some()
            && !matches!(*reference.content().await?, AssetContent::Composed(_))
        {
            bail!(
                "the source map of {} isn't composed",
                asset.path().await?.path
            );
        }
    }
    Ok(())
}

async fn same_content(
    a: ResolvedVc<Box<dyn OutputAsset>>,
    b: ResolvedVc<Box<dyn OutputAsset>>,
) -> Result<bool> {
    let (a, b) = (a.content().await?, b.content().await?);
    Ok(match (&*a, &*b) {
        (AssetContent::Redirect(a), AssetContent::Redirect(b)) => a == b,
        // Flat and composed files are interchangeable: compare their bytes and meta.
        (a, b) => match (a.as_file_content(), b.as_file_content()) {
            (Some(a), Some(b)) => *a.await? == *b.await?,
            _ => false,
        },
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn same_content_compares_flat_and_composed_files() -> Result<()> {
    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions::default(),
        noop_backing_storage(),
    ));
    tt.run_once(async {
        same_content_compares_flat_and_composed_files_operation()
            .read_strongly_consistent()
            .await?;
        anyhow::Ok(())
    })
    .await
}

#[turbo_tasks::function(operation, root)]
async fn same_content_compares_flat_and_composed_files_operation() -> Result<Vc<()>> {
    use turbo_tasks_fs::{
        CellRopeBuilder, ComposedFile, File, FileContent, FileMeta, VirtualFileSystem, rope::Rope,
    };
    use turbopack_core::virtual_output::VirtualOutputAsset;

    let path = Vc::upcast::<Box<dyn FileSystem>>(VirtualFileSystem::new())
        .root()
        .await?
        .join("out.js")?;
    let asset = async |content: AssetContent| -> Result<ResolvedVc<Box<dyn OutputAsset>>> {
        Ok(ResolvedVc::upcast(
            VirtualOutputAsset::new(path.clone(), content.cell())
                .to_resolved()
                .await?,
        ))
    };
    let flat = async |text: &'static str| {
        asset(AssetContent::File(
            FileContent::Content(File::from(text)).resolved_cell(),
        ))
        .await
    };
    // `text` split over an inline segment and a referenced cell.
    let composed = async |head: &'static str, tail: &'static str| {
        let mut builder = CellRopeBuilder::default();
        builder += head;
        builder.push_cell(Rope::from(tail).resolved_cell());
        asset(AssetContent::Composed(
            ComposedFile::new(builder.build_resolved_cell(), FileMeta::default()).resolved_cell(),
        ))
        .await
    };

    let same = composed("sa", "me").await?;
    assert!(same_content(same, composed("s", "ame").await?).await?);
    assert!(same_content(flat("same").await?, same).await?);
    assert!(same_content(same, flat("same").await?).await?);
    assert!(!same_content(flat("same").await?, composed("sa", "ne").await?).await?);
    assert!(!same_content(same, composed("sa", "ne").await?).await?);
    Ok(Vc::cell(()))
}

async fn maybe_load_env(
    asset_context: Vc<Box<dyn AssetContext>>,
    path: FileSystemPath,
) -> Result<Option<ResolvedVc<Box<dyn EvaluatableAsset>>>> {
    let dotenv_path = path.join("input/.env")?;

    if !dotenv_path.read().await?.is_content() {
        return Ok(None);
    }

    let env = DotenvProcessEnv::new(None, dotenv_path.clone());
    let asset = ProcessEnvAsset::new(dotenv_path, Vc::upcast(env))
        .to_evaluatable(asset_context)
        .to_resolved()
        .await?;

    Ok(Some(asset))
}

#[turbo_tasks::function]
fn emotion_transform_plugin() -> Vc<TransformPlugin> {
    Vc::cell(Box::new(
        EmotionTransformer::new(&EmotionTransformConfig::default())
            .expect("Should be able to create emotion transformer"),
    ) as Box<dyn CustomTransformer + Send + Sync>)
}

#[turbo_tasks::function]
fn styled_components_transform_plugin() -> Vc<TransformPlugin> {
    Vc::cell(Box::new(StyledComponentsTransformer::new(
        &StyledComponentsTransformConfig::default(),
    )) as Box<dyn CustomTransformer + Send + Sync>)
}

/// Fixtures built from another fixture's input with
/// [`SnapshotOptions::generate_shallow_source_maps`] (as for an analysis of the output), next to
/// that fixture. The snapshots check each output; this checks that generating the extra maps
/// changes none of the emitted files' names or bytes.
const SHALLOW_SOURCE_MAP_FIXTURES: [(&str, &str); 2] = [
    // Minified per item, the shallow maps without `sourcesContent`: two maps per module.
    ("source_maps/minified", "source_maps/minified_shallow_maps"),
    // Debug ids, the shallow maps with `sourcesContent`: one map shared by both.
    ("debug-ids/node", "debug-ids/node_shared_maps"),
];

#[test]
fn generating_shallow_source_maps_doesnt_change_the_output() {
    fn files(dir: &std::path::Path) -> Vec<(std::ffi::OsString, Vec<u8>)> {
        let mut files = fs::read_dir(dir)
            .unwrap_or_else(|err| panic!("{dir:?}: {err}"))
            .map(|entry| {
                let entry = entry.unwrap();
                (entry.file_name(), fs::read(entry.path()).unwrap())
            })
            .collect::<Vec<_>>();
        files.sort();
        files
    }
    let snapshots = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/snapshot");
    for (base, shallow) in SHALLOW_SOURCE_MAP_FIXTURES {
        let base_files = files(&snapshots.join(base).join("output"));
        assert!(!base_files.is_empty());
        let shallow_files = files(&snapshots.join(shallow).join("output"));
        assert!(
            base_files == shallow_files,
            "{shallow} must emit the same files as {base}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runtime_source_map_generation_requests() -> Result<()> {
    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions::default(),
        noop_backing_storage(),
    ));
    tt.run_once(async {
        runtime_source_map_generation_operation()
            .read_strongly_consistent()
            .await?;
        anyhow::Ok(())
    })
    .await
}

#[turbo_tasks::function(operation, root)]
async fn runtime_source_map_generation_operation() -> Result<Vc<()>> {
    use turbopack_core::source_map::{SourceMap, SourceMapType, SourceMaps, Token};
    use turbopack_ecmascript::StaticEcmascriptCode;
    use turbopack_ecmascript_runtime::embed_file_path;

    fn has_sources_content(map: &serde_json::Value) -> bool {
        map["sourcesContent"]
            .as_array()
            .is_some_and(|contents| contents.iter().any(serde_json::Value::is_string))
            || map["sections"].as_array().is_some_and(|sections| {
                sections
                    .iter()
                    .any(|section| has_sources_content(&section["map"]))
            })
    }

    let environment = Environment::new(ExecutionEnvironment::Browser(
        BrowserEnvironment {
            dom: true,
            web_worker: false,
            service_worker: false,
            browserslist_query: rcstr!("last 1 Chrome version"),
        }
        .resolved_cell(),
    ));
    for generation in [
        SourceMapGenerationOptions::NONE,
        SourceMapGenerationOptions::from_emitted(Some(SourceMapType::Full)),
        SourceMapGenerationOptions::from_emitted(Some(SourceMapType::Shallow)),
        SourceMapGenerationOptions {
            full: false,
            shallow: true,
            shallow_sources_content: false,
        },
        SourceMapGenerationOptions {
            full: true,
            shallow: true,
            shallow_sources_content: false,
        },
        SourceMapGenerationOptions {
            full: true,
            shallow: true,
            shallow_sources_content: true,
        },
    ] {
        let asset_context = turbopack::get_runtime_asset_context(environment, generation);
        let code = StaticEcmascriptCode::new(
            asset_context,
            embed_file_path(rcstr!("shared/runtime/runtime-utils.ts"))
                .owned()
                .await?,
        )
        .code()
        .await?;
        assert_eq!(
            code.has_source_map(),
            generation.should_generate_any_source_maps()
        );
        assert_eq!(
            code.has_source_map_for(SourceMapType::Full),
            generation.full && generation.should_generate_any_source_maps()
        );
        assert_eq!(
            code.has_source_map_for(SourceMapType::Shallow),
            generation.shallow && generation.should_generate_any_source_maps()
        );
        let maps = code.source_maps()?;
        for ty in [SourceMapType::Full, SourceMapType::Shallow] {
            if let Some(map) = maps.get(ty) {
                let bytes = map.to_bytes();
                let decoded = SourceMap::new_from_rope(map)?.expect("valid runtime map");
                assert!(
                    decoded
                        .tokens()
                        .any(|token| matches!(token, Token::Original(_)))
                );
                let map = serde_json::from_slice(&bytes)?;
                assert_eq!(
                    has_sources_content(&map),
                    ty == SourceMapType::Full || generation.shallow_sources_content,
                );
            }
        }
        if generation.full && generation.shallow {
            assert_eq!(
                matches!(maps, SourceMaps::Shared(_)),
                generation.shallow_sources_content,
            );
        }
    }
    Ok(Vc::cell(()))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn inline_generated_module_context_options() -> Result<()> {
    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions::default(),
        noop_backing_storage(),
    ));
    tt.run_once(async {
        inline_generated_module_context_options_operation()
            .read_strongly_consistent()
            .await?;
        anyhow::Ok(())
    })
    .await
}

#[turbo_tasks::function(operation, root)]
async fn inline_generated_module_context_options_operation() -> Result<Vc<()>> {
    use turbo_tasks_fs::{FileContent, VirtualFileSystem};
    use turbopack_core::{
        asset::AssetContent,
        reference_type::{EcmaScriptModulesReferenceSubType, TurbopackUseAttributes},
        source_map::{SourceMapGenerationOptions, SourceMapType},
        virtual_source::VirtualSource,
    };
    use turbopack_ecmascript::{EcmascriptAnalyzable, EcmascriptModuleAsset, SpecifiedModuleType};

    let root = Vc::upcast::<Box<dyn FileSystem>>(VirtualFileSystem::new())
        .root()
        .owned()
        .await?;
    let environment = Environment::new(ExecutionEnvironment::Browser(
        BrowserEnvironment {
            dom: true,
            web_worker: false,
            service_worker: false,
            browserslist_query: rcstr!("last 1 Chrome version"),
        }
        .resolved_cell(),
    ))
    .to_resolved()
    .await?;
    let compile_time_info = CompileTimeInfo::new(*environment);
    for (mode, map_type) in [
        (AnalyzeMode::tracing(), None),
        (AnalyzeMode::code_generation_and_tracing(), None),
        (
            AnalyzeMode::code_generation_and_tracing(),
            Some(SourceMapType::Shallow),
        ),
        (
            AnalyzeMode::code_generation_and_tracing(),
            Some(SourceMapType::Full),
        ),
    ] {
        let generation = SourceMapGenerationOptions::from_emitted(map_type);
        let asset_context = ModuleAssetContext::new(
            Default::default(),
            compile_time_info,
            ModuleOptionsContext {
                rules: vec![(
                    ContextCondition::InDirectory("data".into()),
                    ModuleOptionsContext {
                        analyze_mode: mode,
                        // Normal ECMAScript rules in this directory get a preset-env transform.
                        environment: Some(environment),
                        ecmascript: EcmascriptOptionsContext {
                            source_map_generation_options: generation,
                            ..Default::default()
                        },
                        ..Default::default()
                    }
                    .resolved_cell(),
                )],
                ..Default::default()
            }
            .cell(),
            ResolveOptionsContext::default().cell(),
            Layer::new(rcstr!("test")),
        );

        for (kind, input, expected_type) in [
            ("json", "{}", SpecifiedModuleType::CommonJs),
            ("bytes", "bytes", SpecifiedModuleType::EcmaScript),
            ("text", "text", SpecifiedModuleType::EcmaScript),
            ("raw", "raw", SpecifiedModuleType::EcmaScript),
            (
                "ecmascript",
                "export default 42",
                SpecifiedModuleType::Automatic,
            ),
            (
                "typescript",
                "export default 42 as number",
                SpecifiedModuleType::Automatic,
            ),
        ] {
            // A rename can move the source into the directory with the non-default options.
            let (path, rename_as) = if kind == "raw" {
                ("input.dat", Some(rcstr!("data/*")))
            } else {
                ("data/input.dat", None)
            };
            let source = VirtualSource::new(
                root.join(path)?,
                AssetContent::file(FileContent::Content(input.into()).cell()),
            );
            let module = asset_context
                .process(
                    Vc::upcast(source),
                    ReferenceType::EcmaScriptModules(
                        EcmaScriptModulesReferenceSubType::ImportWithTurbopackUse(Box::new(
                            TurbopackUseAttributes {
                                loader: None,
                                rename_as,
                                module_type: Some(kind.into()),
                            },
                        )),
                    ),
                )
                .module()
                .to_resolved()
                .await?;
            let module = ResolvedVc::try_downcast_type::<EcmascriptModuleAsset>(module)
                .context("expected an ECMAScript module")?;
            let options = module.options().await?;
            assert_eq!(options.specified_module_type, expected_type, "{kind}");
            assert_eq!(options.analyze_mode, mode, "{kind}");
            assert!(
                module.await?.transforms.await?.is_empty(),
                "{kind}: inline overrides should skip ECMAScript input transforms"
            );
            let content = module.module_content_without_analysis().await?;
            for ty in [SourceMapType::Full, SourceMapType::Shallow] {
                assert_eq!(
                    content.source_maps.get(ty).is_some(),
                    map_type == Some(ty),
                    "{kind}: {ty:?}"
                );
            }
        }
    }
    Ok(Vc::cell(()))
}
