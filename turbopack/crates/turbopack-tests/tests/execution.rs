#![cfg(test)]
#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

mod util;

use std::{env, fs::canonicalize, path::PathBuf, time::Duration};

use anyhow::{Context, Result, bail};
use bincode::{Decode, Encode};
use serde::Deserialize;
use tracing_subscriber::{Registry, layer::SubscriberExt, util::SubscriberInitExt};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    Completion, Effects, NonLocalValue, OperationVc, ReadRef, ResolvedVc, TurboTasks, Vc,
    debug::ValueDebugFormat, read_strongly_consistent_and_apply_effects,
    resolve_strongly_consistent_and_take_and_apply_effects, take_effects,
};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
use turbo_tasks_env::CommandLineProcessEnv;
use turbo_tasks_fs::{
    DiskFileSystem, File, FileContent, FileSystem, FileSystemEntryType, FileSystemPath,
    json::parse_json_with_source_context,
};
use turbo_unix_path::sys_to_unix;
use turbopack::{
    ModuleAssetContext, emit_asset,
    global_module_ids::get_global_module_id_strategy,
    module_options::{
        EcmascriptOptionsContext, ModuleOptionsContext, TypescriptTransformOptions,
        side_effect_free_packages_glob,
    },
};
use turbopack_browser::BrowserChunkingContext;
use turbopack_core::{
    asset::AssetContent,
    chunk::{ChunkingConfig, ChunkingContextExt, availability_info::AvailabilityInfo},
    compile_time_defines,
    compile_time_info::CompileTimeInfo,
    condition::ContextCondition,
    context::AssetContext,
    environment::{BrowserEnvironment, Environment, ExecutionEnvironment, NodeJsEnvironment},
    file_source::FileSource,
    ident::Layer,
    issue::{CollectibleIssuesExt, IssueFilter, IssueSeverity},
    module::Module,
    module_graph::{
        GraphEntries, ModuleGraph, ModuleGraphOptions, SingleModuleGraph,
        binding_usage_info::{BindingUsageInfo, compute_binding_usage_info},
        chunk_group_info::{ChunkGroupEntry, ChunkGroupKey, EntryHeuristics},
    },
    output::{OutputAsset, OutputAssets},
    reference_type::{EntryReferenceSubType, InnerAssets, ReferenceType},
    resolve::{
        ExternalTraced, ExternalType, ResolveResult,
        options::{
            ImportMap, ImportMapResult, ImportMapping, ImportMappingReplacement,
            ReplacedImportMapping,
        },
        parse::Request,
        pattern::Pattern,
    },
    virtual_source::VirtualSource,
};
use turbopack_css::{chunk::CssChunkType, emit_options::CssEmitOptions};
use turbopack_ecmascript::{chunk::EcmascriptChunkType, emit_options::EcmascriptEmitOptions};
use turbopack_ecmascript_runtime::RuntimeType;
use turbopack_node::{
    NodePoolOptions, child_process_backend,
    debug::should_debug,
    evaluate::{evaluate, get_evaluate_entries},
};
use turbopack_nodejs::NodeJsChunkingContext;
use turbopack_resolve::resolve_options_context::ResolveOptionsContext;
use turbopack_test_utils::{jest::JestRunResult, snapshot::UPDATE};
use turbopack_trace_utils::{
    filter_layer::FilterLayer, raw_trace::RawTraceLayer, trace_writer::TraceWriter,
    tracing_presets::TRACING_TURBO_TASKS_TARGETS,
};

use crate::util::REPO_ROOT;

#[turbo_tasks::value]
struct RunTestResult {
    js_result: ResolvedVc<JsResult>,
    path: FileSystemPath,
}

#[turbo_tasks::value]
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsResult {
    uncaught_exceptions: Vec<String>,
    unhandled_rejections: Vec<String>,
    #[turbo_tasks(unsafe_ignore)]
    jest_result: JestRunResult,
    /// Set for a `diagnosticsOnly` test, which runs nothing and only checks the issues of its
    /// build.
    #[serde(skip)]
    diagnostics_only: bool,
}

impl JsResult {
    fn empty() -> Vc<Self> {
        JsResult {
            uncaught_exceptions: vec![],
            unhandled_rejections: vec![],
            jest_result: JestRunResult {
                test_results: vec![],
            },
            diagnostics_only: false,
        }
        .cell()
    }

    fn diagnostics_only() -> Vc<Self> {
        JsResult {
            uncaught_exceptions: vec![],
            unhandled_rejections: vec![],
            jest_result: JestRunResult {
                test_results: vec![],
            },
            diagnostics_only: true,
        }
        .cell()
    }
}

#[turbo_tasks::value(task_input)]
#[derive(Copy, Clone, Debug, Hash)]
enum IssueSnapshotMode {
    Snapshots,
    NoSnapshots,
}

// To minimize test path length and consistency with snapshot tests,
// node_modules is stored as a sibling of the test fixtures. Don't run
// it as a test.
//
// "Skip" directories named `__skipped__`, which include test directories to
// skip.
#[testing::fixture(
    "tests/execution/*/*/*/input/index.js",
    exclude("node_modules|__skipped__")
)]
fn test(resource: PathBuf) {
    let resource = resource.parent().unwrap().parent().unwrap().to_path_buf();
    let messages = get_messages(run(resource, IssueSnapshotMode::Snapshots).unwrap());
    if !messages.is_empty() {
        panic!(
            "Failed with error(s) in the following test(s):\n\n{}",
            messages.join("\n\n--\n")
        )
    }
}

#[testing::fixture("tests/execution/*/*/__skipped__/*/input/index.js")]
#[should_panic]
fn test_skipped_fails(resource: PathBuf) {
    let resource = resource.parent().unwrap().parent().unwrap().to_path_buf();

    let JsResult {
        // Ignore uncaught exceptions for skipped tests.
        uncaught_exceptions: _,
        unhandled_rejections: _,
        jest_result,
        diagnostics_only: _,
    } = run(resource, IssueSnapshotMode::NoSnapshots).unwrap();

    // Assert that this skipped test itself has at least one browser test which
    // fails.
    assert!(
        // Skipped tests sometimes have errors (e.g. unsupported syntax) that prevent tests from
        // running at all. Allow them to have empty results.
        jest_result.test_results.is_empty()
            || jest_result
                .test_results
                .into_iter()
                .any(|r| !r.errors.is_empty()),
        "Expected an error, but the test passed?"
    );
}

fn get_messages(js_results: JsResult) -> Vec<String> {
    let mut messages = vec![];

    // A `diagnosticsOnly` test checks its issues instead, see `run_inner_operation`.
    if js_results.jest_result.test_results.is_empty() && !js_results.diagnostics_only {
        messages.push("No tests were run.".to_string());
    }

    for test_result in js_results.jest_result.test_results {
        // It's possible to fail multiple tests across these tests,
        // so collect them and fail the respective test in Rust with
        // an aggregate message.
        if !test_result.errors.is_empty() {
            messages.push(format!(
                "\"{}\":\n{}",
                test_result.test_path[1..].join(" > "),
                test_result.errors.join("\n")
            ));
        }
    }

    for uncaught_exception in js_results.uncaught_exceptions {
        messages.push(format!("Uncaught exception: {uncaught_exception}"));
    }

    for unhandled_rejection in js_results.unhandled_rejections {
        messages.push(format!("Unhandled rejection: {unhandled_rejection}"));
    }

    messages
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn run(resource: PathBuf, snapshot_mode: IssueSnapshotMode) -> Result<JsResult> {
    // Clean up old output files.
    let output_path = resource.join("output");
    if output_path.exists() {
        std::fs::remove_dir_all(&output_path)?;
    }

    let subscriber = Registry::default();

    let trace = TRACING_TURBO_TASKS_TARGETS.join(",");
    let subscriber = subscriber.with(FilterLayer::try_new(&trace).unwrap());

    std::fs::create_dir_all(&output_path)
        .context("Unable to create output directory")
        .unwrap();

    // Set up a `tracing_subscriber` for debugging -- We can only do this when using nextest, as
    // `cargo test` runs all execution test cases in the same process.
    //
    // Configuring `tracing_subscriber` requires process-global side-effects. We can't use a
    // thread-local subscriber because we're not fully single-threaded, even with the
    // `current_thread` tokio executor.
    //
    // https://nexte.st/docs/configuration/env-vars/#environment-variables-nextest-sets
    let _trace_writer_guard = if env::var_os("NEXTEST").is_some() {
        let trace_file = output_path.join("trace-turbopack");
        let trace_writer = std::fs::File::create(trace_file.clone()).unwrap();
        let (trace_writer, trace_writer_guard) = TraceWriter::new(trace_writer);
        let subscriber = subscriber.with(RawTraceLayer::new(trace_writer));

        subscriber.init();

        Some(trace_writer_guard)
    } else {
        None
    };

    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions {
            storage_mode: None,
            dependency_tracking: *UPDATE,
            ..Default::default()
        },
        noop_backing_storage(),
    ));

    #[turbo_tasks::value(serialization = "skip", evict = "never")]
    struct JsResultWithEffects {
        result: ReadRef<JsResult>,
        effects: Effects,
    }

    #[turbo_tasks::function(operation, root)]
    async fn run_inner_operation(
        resource: RcStr,
        snapshot_mode: IssueSnapshotMode,
    ) -> Result<Vc<JsResult>> {
        let prepared_test = prepare_test(resource).to_resolved().await?;
        let run_result_op = run_test_operation(prepared_test);
        if snapshot_mode == IssueSnapshotMode::Snapshots {
            snapshot_issues(*prepared_test, run_result_op).await?;
        }

        let result = (*run_result_op.connect().await?.js_result.await?).clone();

        if result.diagnostics_only {
            let issues = run_result_op
                .peek_issues()
                .get_plain_issues(&IssueFilter::everything())
                .await?;
            if !issues.iter().any(|issue| {
                matches!(
                    issue.severity,
                    IssueSeverity::Bug | IssueSeverity::Fatal | IssueSeverity::Error
                )
            }) {
                bail!(
                    "A `diagnosticsOnly` test runs nothing, so its build must report an error, \
                     but it reported none"
                );
            }
        }

        Ok(result.cell())
    }

    /// Wrapper operation that collects all effects (including snapshot issue file writes) from
    /// [`run_inner_operation`].
    #[turbo_tasks::function(operation, root)]
    async fn run_inner_operation_with_effects(
        resource: RcStr,
        snapshot_mode: IssueSnapshotMode,
    ) -> Result<Vc<JsResultWithEffects>> {
        let op = run_inner_operation(resource, snapshot_mode);
        // Collectibles are only stable after a strongly consistent read of their source.
        let result = op.read_strongly_consistent().await?.clone();
        let effects = take_effects(op).await?;
        Ok(JsResultWithEffects { result, effects }.cell())
    }

    tt.run_once(async move {
        let op = run_inner_operation_with_effects(resource.to_str().unwrap().into(), snapshot_mode);
        let result_with_effects =
            read_strongly_consistent_and_apply_effects(op, |v| &v.effects).await?;

        Ok((*result_with_effects.result).clone())
    })
    .await
}

#[derive(PartialEq, Eq, Debug, Deserialize, ValueDebugFormat, NonLocalValue, Encode, Decode)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TestOptions {
    #[serde(default = "default_true")]
    follow_reexports: bool,
    #[serde(default)]
    module_fragments_enabled: bool,
    #[serde(default = "default_true")]
    remove_unused_imports: bool,
    #[serde(default = "default_true")]
    remove_unused_exports: bool,
    #[serde(default = "default_true")]
    scope_hoisting: bool,
    #[serde(default = "default_true")]
    infer_module_side_effects: bool,
    #[serde(default)]
    cjs_tree_shaking: bool,
    #[serde(default = "default_true")]
    mangle_export_names: bool,
    #[serde(default = "default_true")]
    mangle_via_materialized_namespace_object: bool,
    #[serde(default = "default_true")]
    cross_module_constants: bool,
    #[serde(default)]
    cjs_scope_hoisting: bool,
    #[serde(default)]
    minify: bool,
    #[serde(default)]
    production_chunking: bool,
    /// Sets an ecmascript chunking config for unminified code: a min chunk size of 10 000, a max
    /// chunk count per group of 60, a max merge chunk size of 100 000, a max chunk size of
    /// 1 000 000, a request cost of 10 000, and `split_shared`, `split_vendor_packages` and
    /// `merge_small` enabled. Overridden by `min_chunk_size`, `max_chunk_count_per_group`,
    /// `max_chunk_size`, `request_cost`, `split_shared`, `split_vendor_packages` and `merge_small`
    /// when set. Without `production_chunking` or `dev_chunking`, all chunk items of a chunk type
    /// are put into a single chunk.
    #[serde(default)]
    dev_chunking: bool,
    /// Overrides `split_shared` of the `dev_chunking` config.
    #[serde(default)]
    split_shared: Option<bool>,
    /// Overrides `split_vendor_packages` of the `dev_chunking` config.
    #[serde(default)]
    split_vendor_packages: Option<bool>,
    /// Overrides `merge_small` of the `dev_chunking` config.
    #[serde(default)]
    merge_small: Option<bool>,
    /// `max_chunk_size` of the ecmascript chunking config when `production_chunking` or
    /// `dev_chunking` is enabled.
    #[serde(default)]
    max_chunk_size: usize,
    /// Overrides `min_chunk_size` (default `2000`, or `10000` for `dev_chunking`).
    #[serde(default)]
    min_chunk_size: Option<usize>,
    /// Overrides `max_chunk_count_per_group` (default `40`, or `60` for `dev_chunking`).
    #[serde(default)]
    max_chunk_count_per_group: Option<usize>,
    /// A tiny request cost makes merging different chunk groups unbeneficial.
    #[serde(default)]
    request_cost: Option<u64>,
    #[serde(default)]
    generate_component_chunks: bool,
    #[serde(default)]
    min_component_chunk_size: usize,
    #[serde(default)]
    global_module_ids: bool,
    /// Assign numeric module ids, as production builds do, instead of the
    /// human-readable ident-based ids tests use by default.
    #[serde(default)]
    numeric_module_ids: bool,
    /// Packages that are assumed to be side effect free, unless they declare otherwise in their
    /// package.json.
    #[serde(default)]
    side_effect_free_packages: Vec<RcStr>,
    /// Whether a request starting with `/` resolves from the test's directory. Set this to `false`
    /// to leave `ResolveOptions::server_relative_root` unset, as an embedder that doesn't support
    /// such requests would, which makes them unresolvable.
    #[serde(default = "default_true")]
    server_relative_root: bool,
    /// Additionally builds `input/page.js` for the browser, into `output/browser/`, before the
    /// test runs. The test (`input/index.js`) still runs in Node.js and loads the page with the
    /// `__helpers__/browser.js` emulation of the page and its workers.
    #[serde(default)]
    browser: bool,
    /// Include federation support in the browser runtime for this fixture.
    #[serde(default)]
    support_module_federation: bool,
    /// Only builds the browser page and checks the issues it reports: nothing runs. Requires
    /// `browser`. The build must report at least one error, which is compared to `issues/`.
    #[serde(default)]
    diagnostics_only: bool,
}

fn default_true() -> bool {
    true
}

impl Default for TestOptions {
    fn default() -> Self {
        Self {
            follow_reexports: default_true(),
            module_fragments_enabled: false,
            remove_unused_exports: default_true(),
            remove_unused_imports: default_true(),
            scope_hoisting: default_true(),
            cjs_tree_shaking: false,
            mangle_export_names: default_true(),
            mangle_via_materialized_namespace_object: default_true(),
            cjs_scope_hoisting: false,
            cross_module_constants: true,
            infer_module_side_effects: default_true(),
            minify: false,
            production_chunking: false,
            dev_chunking: false,
            split_shared: None,
            split_vendor_packages: None,
            merge_small: None,
            max_chunk_size: 0,
            min_chunk_size: None,
            max_chunk_count_per_group: None,
            request_cost: None,
            generate_component_chunks: false,
            min_component_chunk_size: 0,
            global_module_ids: false,
            numeric_module_ids: false,
            side_effect_free_packages: Vec::new(),
            server_relative_root: default_true(),
            browser: false,
            support_module_federation: false,
            diagnostics_only: false,
        }
    }
}

#[turbo_tasks::value]
struct PreparedTest {
    path: FileSystemPath,
    project_path: FileSystemPath,
    tests_path: FileSystemPath,
    project_root: FileSystemPath,
    options: TestOptions,
}

#[turbo_tasks::function]
async fn prepare_test(resource: RcStr) -> Result<Vc<PreparedTest>> {
    let resource_path = canonicalize(&resource)?;
    assert!(resource_path.exists(), "{resource} does not exist");
    assert!(
        resource_path.is_dir(),
        "{} is not a directory. Execution tests must be directories.",
        resource_path.to_str().unwrap()
    );

    let root_fs = DiskFileSystem::new(rcstr!("workspace"), Vc::cell(REPO_ROOT.clone()));
    let project_fs = DiskFileSystem::new(rcstr!("project"), Vc::cell(REPO_ROOT.clone()));
    let project_root = project_fs.root().owned().await?;

    let relative_path = resource_path.strip_prefix(&*REPO_ROOT).with_context(|| {
        format!(
            "stripping repo root {:?} from resource path {:?}",
            REPO_ROOT,
            resource_path.display()
        )
    })?;
    let relative_path = RcStr::from(sys_to_unix(relative_path.to_str().unwrap()));
    let path = root_fs.root().await?.join(&relative_path)?;
    let project_path = project_root.join(&relative_path)?;
    let tests_path = project_fs
        .root()
        .await?
        .join("turbopack/crates/turbopack-tests")?;

    let options_file = path.join("options.json")?;

    let mut options = TestOptions::default();
    if matches!(*options_file.get_type().await?, FileSystemEntryType::File)
        && let FileContent::Content(content) = &*options_file.read().await?
    {
        options =
            serde_json::from_reader(content.read()).context("Unable to parse options.json")?;
    }
    if options.diagnostics_only && !options.browser {
        bail!("`diagnosticsOnly` requires `browser` in options.json");
    }

    Ok(PreparedTest {
        path: path.clone(),
        project_path: project_path.clone(),
        tests_path: tests_path.clone(),
        project_root,
        options,
    }
    .cell())
}

/// The asset context of a test build. The Node.js build of the test and the browser build of
/// `input/page.js` share it, except for the environment and the options for Node.js only.
async fn test_asset_context(
    prepared_test: &PreparedTest,
    env: ResolvedVc<Environment>,
    target: TestTarget,
) -> Result<Vc<Box<dyn AssetContext>>> {
    let PreparedTest {
        project_path,
        project_root,
        options,
        ..
    } = prepared_test;
    let node_js = target == TestTarget::NodeJs;

    let compile_time_info = CompileTimeInfo::builder(env)
        .defines(
            compile_time_defines!(
                process.turbopack = true,
                process.env.TURBOPACK = "1",
                process.env.NODE_ENV = "production",
            )
            .resolved_cell(),
        )
        .cell()
        .await?;

    let mut import_map = ImportMap::empty();
    import_map.insert_wildcard_alias(
        rcstr!("generated-chain/"),
        ImportMapping::Dynamic(ResolvedVc::upcast(
            GeneratedChainReplacer {
                dir: project_path.join("input/generated-chain")?,
            }
            .resolved_cell(),
        ))
        .resolved_cell(),
    );
    import_map.insert_wildcard_alias(
        rcstr!("esm-external/"),
        ImportMapping::External(
            Some(rcstr!("*")),
            ExternalType::EcmaScriptModule,
            ExternalTraced::Untraced,
        )
        .resolved_cell(),
    );
    import_map.insert_exact_alias(
        rcstr!("jest-circus"),
        ImportMapping::External(None, ExternalType::CommonJs, ExternalTraced::Untraced)
            .resolved_cell(),
    );
    import_map.insert_exact_alias(
        "expect",
        ImportMapping::External(None, ExternalType::CommonJs, ExternalTraced::Untraced)
            .resolved_cell(),
    );
    import_map.insert_exact_alias(
        rcstr!("testGlobalExternalValue"),
        ImportMapping::External(None, ExternalType::Global, ExternalTraced::Untraced)
            .resolved_cell(),
    );

    let side_effect_free_packages = if options.side_effect_free_packages.is_empty() {
        None
    } else {
        Some(
            side_effect_free_packages_glob(Vc::cell(options.side_effect_free_packages.clone()))
                .to_resolved()
                .await?,
        )
    };

    let mut fallback_import_map = ImportMap::empty();
    fallback_import_map.insert_exact_alias(
        rcstr!("fallback"),
        ImportMapping::External(
            None,
            ExternalType::EcmaScriptModule,
            ExternalTraced::Untraced,
        )
        .resolved_cell(),
    );

    let asset_context: Vc<Box<dyn AssetContext>> = Vc::upcast(ModuleAssetContext::new(
        Default::default(),
        compile_time_info,
        ModuleOptionsContext {
            ecmascript: EcmascriptOptionsContext {
                enable_typescript_transform: Some(
                    TypescriptTransformOptions::default().resolved_cell(),
                ),
                enable_import_as_bytes: true,
                import_externals: true,
                enable_exports_info_inlining: true,
                cjs_tree_shaking: options.cjs_tree_shaking,
                mangle_export_names: options.mangle_export_names,
                mangle_via_materialized_namespace_object: options
                    .mangle_via_materialized_namespace_object,
                cjs_scope_hoisting: options.cjs_scope_hoisting,
                cross_module_constants: options.cross_module_constants,
                infer_module_side_effects: options.infer_module_side_effects,
                ..Default::default()
            },
            environment: Some(env),
            follow_reexports: options.follow_reexports,
            module_fragments_enabled: options.module_fragments_enabled,
            side_effect_free_packages,
            rules: vec![(
                ContextCondition::InNodeModules,
                ModuleOptionsContext {
                    follow_reexports: options.follow_reexports,
                    module_fragments_enabled: options.module_fragments_enabled,
                    side_effect_free_packages,
                    ..Default::default()
                }
                .resolved_cell(),
            )],
            ..Default::default()
        }
        .cell(),
        ResolveOptionsContext {
            enable_typescript: true,
            enable_node_modules: Some(project_root.clone()),
            enable_node_native_modules: node_js,
            enable_node_externals: node_js,
            custom_conditions: vec![rcstr!("development")],
            // A `/`-rooted request resolves from the test's own directory, which is not the root
            // of the filesystem (that is the repository root), so the two are distinguishable.
            server_relative_root: options.server_relative_root.then(|| project_path.clone()),
            rules: vec![(
                ContextCondition::InNodeModules,
                ResolveOptionsContext {
                    enable_node_modules: Some(project_root.clone()),
                    custom_conditions: vec![rcstr!("development")],
                    browser: true,
                    ..Default::default()
                }
                .resolved_cell(),
            )],
            browser: true,
            module: true,
            import_map: Some(import_map.resolved_cell()),
            fallback_import_map: Some(fallback_import_map.resolved_cell()),
            ..Default::default()
        }
        .cell(),
        Layer::new(rcstr!("test")),
    ));
    Ok(asset_context)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TestTarget {
    NodeJs,
    Browser,
}

#[turbo_tasks::function(operation, root)]
async fn run_test_operation(prepared_test: ResolvedVc<PreparedTest>) -> Result<Vc<RunTestResult>> {
    let prepared = &*prepared_test.await?;
    let PreparedTest {
        path,
        project_path,
        tests_path,
        project_root,
        options,
    } = prepared;

    if options.browser {
        // The page must be on disk before the test loads it. Like the evaluate pool does for the
        // Node.js chunks, apply the effects from inside this task. They may be applied again when
        // this task is invalidated, which only rewrites the same files.
        resolve_strongly_consistent_and_take_and_apply_effects(emit_browser_page_operation(
            prepared_test,
        ))
        .await?;

        if options.diagnostics_only {
            return Ok(RunTestResult {
                js_result: JsResult::diagnostics_only().to_resolved().await?,
                path: path.clone(),
            }
            .cell());
        }
    }

    let jest_entry_path = tests_path.join("js/jest-entry.ts")?;
    let test_path = project_path.join("input/index.js")?;

    let chunk_root_path = path.join("output")?;
    // Static assets live inside the output root so that they are emitted together with the
    // chunks, which lets tests check that a referenced asset was actually written.
    let static_root_path = chunk_root_path.join("static")?;

    let chunk_root_path_in_root_path_offset = project_path
        .join("output")?
        .get_relative_path_to(project_root)
        .context("Project path is in root path")?;

    let env = Environment::new(ExecutionEnvironment::NodeJsBuildTime(
        NodeJsEnvironment::default().resolved_cell(),
    ))
    .to_resolved()
    .await?;

    let asset_context = test_asset_context(prepared, env, TestTarget::NodeJs).await?;

    let jest_entry_source = FileSource::new(jest_entry_path);
    let test_source = FileSource::new(test_path);

    let test_asset = asset_context
        .process(
            Vc::upcast(test_source),
            ReferenceType::Internal(InnerAssets::empty().to_resolved().await?),
        )
        .module()
        .to_resolved()
        .await?;

    let jest_entry_asset = asset_context
        .process(
            Vc::upcast(jest_entry_source),
            ReferenceType::Internal(ResolvedVc::cell([(rcstr!("TESTS"), test_asset)].into())),
        )
        .module();

    // Keep a process per pool, like in dev, so that the tests don't wait for processes to boot.
    let node_backend = child_process_backend(NodePoolOptions {
        idle_timeout: Duration::from_secs(1),
        min_idle: 1,
    });

    let entries = get_evaluate_entries(jest_entry_asset, asset_context, node_backend, None);

    let (module_graph, binding_usage) =
        test_module_graph(entries.graph_entries().to_resolved().await?, options);

    let mut builder = NodeJsChunkingContext::builder(
        project_root.clone(),
        chunk_root_path.clone(),
        chunk_root_path_in_root_path_offset,
        static_root_path.clone(),
        chunk_root_path,
        static_root_path,
        env,
        RuntimeType::Development,
    )
    .source_map_source_type(turbopack_core::chunk::SourceMapSourceType::RelativeUri)
    .module_merging(options.scope_hoisting)
    .export_usage(if options.remove_unused_exports {
        Some(binding_usage.unwrap().connect().to_resolved().await?)
    } else {
        None
    });

    // Production builds assign numeric module ids; the default ident-based ids are strings.
    // Exercising both matters for code that keys off the module cache, since `ModuleId` is
    // `string | number`.
    if options.global_module_ids || options.numeric_module_ids {
        builder = builder.module_id_strategy(
            get_global_module_id_strategy(module_graph)
                .to_resolved()
                .await?,
        );
    }

    if options.minify {
        let ecma_opts = EcmascriptEmitOptions::builder()
            .preset_minify_optimal_size()
            .build();
        let css_opts = CssEmitOptions::builder().preset_minify().build();
        builder = builder
            .emit_option(ResolvedVc::upcast(ecma_opts.resolved_cell()))
            .emit_option(ResolvedVc::upcast(css_opts.resolved_cell()));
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
        let (ecmascript_config, css_config) = production_chunking_configs(options);
        builder = builder
            .chunking_config(
                Vc::<EcmascriptChunkType>::default().to_resolved().await?,
                ecmascript_config,
            )
            .chunking_config(
                Vc::<CssChunkType>::default().to_resolved().await?,
                css_config,
            )
            .nested_async_availability(true);
    }
    if options.dev_chunking {
        // Sizes for unminified chunk items.
        builder = builder.chunking_config(
            Vc::<EcmascriptChunkType>::default().to_resolved().await?,
            ChunkingConfig {
                min_chunk_size: options.min_chunk_size.unwrap_or(10_000),
                max_chunk_count_per_group: options.max_chunk_count_per_group.unwrap_or(60),
                max_merge_chunk_size: 100_000,
                max_chunk_size: if options.max_chunk_size != 0 {
                    options.max_chunk_size
                } else {
                    1_000_000
                },
                request_cost: Some(options.request_cost.unwrap_or(10_000)),
                split_shared: options.split_shared.unwrap_or(true),
                split_vendor_packages: options.split_vendor_packages.unwrap_or(true),
                merge_small: options.merge_small.unwrap_or(true),
                ..Default::default()
            },
        );
    }
    let chunking_context = builder.build();

    let res = evaluate(
        entries,
        path.clone(),
        Vc::upcast(CommandLineProcessEnv::new()),
        node_backend,
        Vc::upcast(test_source),
        Vc::upcast(chunking_context),
        module_graph,
        vec![],
        Completion::immutable(),
        should_debug("execution_test"),
    )
    .await?;

    let Some(str) = &*res else {
        return Ok(RunTestResult {
            js_result: JsResult::empty().to_resolved().await?,
            path: path.clone(),
        }
        .cell());
    };

    Ok(RunTestResult {
        js_result: JsResult::resolved_cell(parse_json_with_source_context(str)?),
        path: path.clone(),
    }
    .cell())
}

/// Builds the module graph of a test from its entries. Also returns the binding usage info when
/// unused imports or exports are removed.
fn test_module_graph(
    graph_entries: ResolvedVc<GraphEntries>,
    options: &TestOptions,
) -> (Vc<ModuleGraph>, Option<OperationVc<BindingUsageInfo>>) {
    let single_graph = SingleModuleGraph::new_with_entries(
        graph_entries,
        ModuleGraphOptions {
            include_binding_usage: true,
            // `compute_side_effect_free_module_info` (run below via `compute_binding_usage_info`
            // when removing unused imports) reads `side_effects` from the graph node.
            include_side_effects: options.remove_unused_imports,
            // Module merging (driven by `scope_hoisting` in the chunking context) reads
            // `is_mergeable` from the graph node and bails if absent.
            include_mergeable: options.scope_hoisting,
            // `get_global_module_id_strategy` (used for global/numeric ids) reads the
            // stringified ident from the graph node.
            include_ident_strings: options.global_module_ids || options.numeric_module_ids,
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
    (module_graph.connect(), binding_usage)
}

/// The ECMAScript and CSS chunking configs used when `production_chunking` is enabled.
fn production_chunking_configs(options: &TestOptions) -> (ChunkingConfig, ChunkingConfig) {
    (
        ChunkingConfig {
            min_chunk_size: options.min_chunk_size.unwrap_or(2_000),
            max_chunk_count_per_group: options.max_chunk_count_per_group.unwrap_or(40),
            max_merge_chunk_size: 200_000,
            max_chunk_size: options.max_chunk_size,
            request_cost: options.request_cost,
            generate_component_chunks: options.generate_component_chunks,
            min_component_chunk_size: options.min_component_chunk_size,
            ..Default::default()
        },
        ChunkingConfig {
            max_merge_chunk_size: 100_000,
            ..Default::default()
        },
    )
}

/// Builds `input/page.js` for the browser and writes the output to `output/browser/`, together
/// with `page.json`, which lists the chunks the page loads initially, in order. The emulated page
/// in `__helpers__/browser.js` loads them like `<script>` tags in the HTML would.
#[turbo_tasks::function(operation, root)]
async fn emit_browser_page_operation(
    prepared_test: ResolvedVc<PreparedTest>,
) -> Result<Vc<Completion>> {
    let prepared = &*prepared_test.await?;
    let PreparedTest {
        path,
        project_path,
        project_root,
        options,
        ..
    } = prepared;

    let output_root = path.join("output/browser")?;
    let output_root_to_root_path = project_path
        .join("output/browser")?
        .get_relative_path_to(project_root)
        .context("Project path is in root path")?;

    let env = Environment::new(ExecutionEnvironment::Browser(
        BrowserEnvironment {
            dom: true,
            web_worker: false,
            service_worker: false,
            browserslist_query: rcstr!("last 1 Chrome versions"),
        }
        .resolved_cell(),
    ))
    .to_resolved()
    .await?;

    let asset_context = test_asset_context(prepared, env, TestTarget::Browser).await?;
    let page_module = asset_context
        .process(
            Vc::upcast(FileSource::new(project_path.join("input/page.js")?)),
            ReferenceType::Entry(EntryReferenceSubType::default()),
        )
        .module()
        .to_resolved()
        .await?;

    let (module_graph, binding_usage) = test_module_graph(
        GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
            modules: vec![page_module],
            heuristics: EntryHeuristics::default(),
        }])
        .resolved_cell(),
        options,
    );

    let mut builder = BrowserChunkingContext::builder(
        project_root.clone(),
        output_root.clone(),
        output_root_to_root_path,
        output_root.clone(),
        output_root.clone(),
        output_root.join("static")?,
        env,
        RuntimeType::Development,
    )
    .support_module_federation(options.support_module_federation)
    .module_merging(options.scope_hoisting)
    .export_usage(match binding_usage {
        Some(binding_usage) if options.remove_unused_exports => {
            Some(binding_usage.connect().to_resolved().await?)
        }
        _ => None,
    });

    if options.global_module_ids || options.numeric_module_ids {
        builder = builder.module_id_strategy(
            get_global_module_id_strategy(module_graph)
                .to_resolved()
                .await?,
        );
    }

    if options.minify {
        let ecma_opts = EcmascriptEmitOptions::builder()
            .preset_minify_optimal_size()
            .build();
        let css_opts = CssEmitOptions::builder().preset_minify().build();
        builder = builder
            .emit_option(ResolvedVc::upcast(ecma_opts.resolved_cell()))
            .emit_option(ResolvedVc::upcast(css_opts.resolved_cell()));
    }

    if options.remove_unused_imports
        && let Some(binding_usage) = binding_usage
    {
        builder = builder.unused_references(
            binding_usage
                .connect()
                .unused_references()
                .to_resolved()
                .await?,
        );
    }

    if options.production_chunking {
        let (ecmascript_config, css_config) = production_chunking_configs(options);
        builder = builder
            .chunking_config(
                Vc::<EcmascriptChunkType>::default().to_resolved().await?,
                ecmascript_config,
            )
            .chunking_config(
                Vc::<CssChunkType>::default().to_resolved().await?,
                css_config,
            )
            .nested_async_availability(true);
    }
    let chunking_context = builder.build();

    let page = chunking_context.evaluated_chunk_group_assets(
        page_module.ident(),
        ChunkGroupKey::Entry(vec![page_module]),
        module_graph,
        OutputAssets::empty(),
        AvailabilityInfo::root(),
    );

    let mut initial_chunks = Vec::new();
    for asset in page.await?.assets.await? {
        let asset_path = asset.path().await?;
        let Some(chunk_path) = output_root.get_path_to(&asset_path) else {
            bail!("page chunk {asset_path} is outside of {output_root}");
        };
        initial_chunks.push(chunk_path.to_string());
    }
    output_root
        .join("page.json")?
        .write(
            FileContent::Content(File::from(serde_json::to_string_pretty(
                &serde_json::json!({ "chunks": initial_chunks }),
            )?))
            .cell(),
        )
        .as_side_effect()
        .await?;

    for asset in page.expand_all_assets().await? {
        emit_asset(*asset).as_side_effect().await?;
    }

    Ok(Completion::new())
}

#[turbo_tasks::function]
async fn snapshot_issues(
    prepared_test: Vc<PreparedTest>,
    run_result_op: OperationVc<RunTestResult>,
) -> Result<()> {
    let PreparedTest { path, .. } = &*prepared_test.await?;
    let _ = run_result_op.resolve().strongly_consistent().await;

    let plain_issues = run_result_op
        .peek_issues()
        .get_plain_issues(&IssueFilter::everything())
        .await?;

    turbopack_test_utils::snapshot::snapshot_issues(plain_issues, path.join("issues")?, &REPO_ROOT)
        .await
        .context("Unable to handle issues")?;

    Ok(())
}

/// Resolves `generated-chain/<kind>/<n>` to a generated module that loads
/// `generated-chain/<kind>/<n - 1>`, so a test can build a module chain of any depth without
/// fixture files. `<kind>` is `esm` (static `import`) or `cjs` (`require`), and `<n> = 0` is the
/// leaf. Each module exports `depth`, the number of modules from it to the leaf, inclusive.
///
/// When the leaf evaluates, it stores the number of `module evaluation` frames on the stack in
/// `globalThis.__generatedChainEvaluationFrames[kind]`, so a test can check that the chain was
/// evaluated one module at a time instead of being merged into fewer modules.
#[turbo_tasks::value]
struct GeneratedChainReplacer {
    /// The generated modules are placed in this directory, as `<kind>/<n>.js`, so their idents
    /// and output chunks show where they come from.
    dir: FileSystemPath,
}

#[turbo_tasks::value_impl]
impl ImportMappingReplacement for GeneratedChainReplacer {
    #[turbo_tasks::function]
    async fn replace(&self, capture: Vc<Pattern>) -> Result<Vc<ReplacedImportMapping>> {
        let capture = capture.await?;
        let Some((kind, n)) = capture
            .as_constant_string()
            .and_then(|capture| capture.split_once('/'))
        else {
            bail!("expected `generated-chain/<kind>/<n>`, got `generated-chain/{capture:?}`");
        };
        let n: u32 = n
            .parse()
            .with_context(|| format!("invalid depth in `generated-chain/{kind}/{n}`"))?;
        let code = match (kind, n) {
            ("esm", 0) => format!("{}\nexport const depth = 1\n", leaf_prelude(kind)),
            ("esm", n) => format!(
                "import {{ depth as below }} from 'generated-chain/esm/{}'\nexport const depth = \
                 below + 1\n",
                n - 1
            ),
            ("cjs", 0) => format!("{}\nexports.depth = 1;\n", leaf_prelude(kind)),
            ("cjs", n) => format!(
                "exports.depth = require('generated-chain/cjs/{}').depth + 1;\n",
                n - 1
            ),
            (kind, _) => bail!("unknown kind `{kind}` in `generated-chain/{kind}/{n}`"),
        };

        let source = VirtualSource::new(
            self.dir.join(&format!("{kind}/{n}.js"))?,
            AssetContent::file(FileContent::Content(code.into()).cell()),
        )
        .to_resolved()
        .await?;
        Ok(ReplacedImportMapping::Direct(
            ResolveResult::source(ResolvedVc::upcast(source)).resolved_cell(),
        )
        .cell())
    }

    #[turbo_tasks::function]
    fn result(&self, _lookup_path: FileSystemPath, _request: Vc<Request>) -> Vc<ImportMapResult> {
        // `replace` always returns `Direct`, so this is never called.
        ImportMapResult::NoEntry.cell()
    }
}

/// Records how many `module evaluation` frames are on the stack when the leaf of a generated chain
/// evaluates.
fn leaf_prelude(kind: &str) -> String {
    format!(
        "const stackTraceLimit = Error.stackTraceLimit
Error.stackTraceLimit = Infinity
const frames = new Error().stack.split('\\n').filter((line) => line.includes('module evaluation'))
Error.stackTraceLimit = stackTraceLimit
globalThis.__generatedChainEvaluationFrames ??= {{}}
globalThis.__generatedChainEvaluationFrames.{kind} = frames.length"
    )
}
