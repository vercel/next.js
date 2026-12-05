use std::{
    env::current_dir,
    mem::forget,
    path::{MAIN_SEPARATOR, PathBuf},
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result, bail};
use rustc_hash::FxHashSet;
use tracing::Instrument;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    Effects, OperationVc, ReadConsistency, ResolvedVc, TaskId, TransientInstance, TryJoinIterExt,
    TurboTasks, Vc, read_strongly_consistent_and_apply_effects, take_effects,
};
use turbo_tasks_backend::{
    BackendOptions, BackingStorageOptions, GitVersionInfo, StartupCacheState, StorageMode,
    TurboTasksBackend, noop_backing_storage, turbo_backing_storage,
};
use turbo_tasks_fs::FileSystem;
use turbo_unix_path::join_path;
use turbopack::global_module_ids::get_global_module_id_strategy;
use turbopack_browser::{BrowserChunkingContext, CurrentChunkMethod};
use turbopack_cli_utils::issue::{ConsoleUi, LogOptions};
use turbopack_core::{
    chunk::{
        ChunkingConfig, ChunkingContext, ChunkingContextExt, ContentHashing, EmitOption,
        EvaluatableAsset, availability_info::AvailabilityInfo,
    },
    context::AssetContext,
    environment::{BrowserEnvironment, Environment, ExecutionEnvironment, NodeJsEnvironment},
    ident::AssetIdent,
    issue::{IssueReporter, IssueSeverity, handle_issues},
    module::Module,
    module_graph::{
        GraphEntries, ModuleGraph, ModuleGraphOptions, SingleModuleGraph,
        binding_usage_info::compute_binding_usage_info,
        chunk_group_info::{ChunkGroupEntry, ChunkGroupKey, EntryHeuristics},
    },
    output::{OutputAsset, OutputAssets, OutputAssetsWithReferenced},
    reference_type::{EntryReferenceSubType, ReferenceType},
    resolve::{
        origin::{PlainResolveOrigin, ResolveOrigin},
        parse::Request,
    },
    source_map::SourceMapType,
};
use turbopack_css::{chunk::CssChunkType, emit_options::CssEmitOptions};
use turbopack_ecmascript::{chunk::EcmascriptChunkType, emit_options::EcmascriptEmitOptions};
use turbopack_ecmascript_runtime::RuntimeType;
use turbopack_env::dotenv::load_env;
use turbopack_node::{NodePoolOptions, child_process_backend, execution_context::ExecutionContext};
use turbopack_nodejs::NodeJsChunkingContext;
use turbopack_trace_utils::exit::ExitHandler;

use crate::{
    arguments::{BuildArguments, Target},
    contexts::{NodeEnv, get_client_asset_context, get_client_compile_time_info},
    go::{GoBuild, is_go_entry},
    util::{
        EntryRequest, NormalizedDirs, normalize_dirs, normalize_entries, output_fs, project_fs,
        register_shutdown,
    },
};

type Backend = TurboTasksBackend;

pub struct TurbopackBuildBuilder {
    project_dir: RcStr,
    root_dir: RcStr,
    entry_requests: Vec<EntryRequest>,
    browserslist_query: RcStr,
    log_level: IssueSeverity,
    show_all: bool,
    log_detail: bool,
    source_maps_type: Option<SourceMapType>,
    minify: bool,
    target: Target,
    scope_hoist: bool,
    // Prepared inputs detected from .go filenames, not a separate opt-in compiler mode.
    go_entries: Option<Arc<GoBuild>>,
}

impl TurbopackBuildBuilder {
    pub fn new(project_dir: RcStr, root_dir: RcStr) -> Self {
        TurbopackBuildBuilder {
            project_dir,
            root_dir,
            entry_requests: vec![],
            browserslist_query: "last 1 Chrome versions, last 1 Firefox versions, last 1 Safari \
                                 versions, last 1 Edge versions"
                .into(),
            log_level: IssueSeverity::Warning,
            show_all: false,
            log_detail: false,
            source_maps_type: Some(SourceMapType::Full),
            minify: true,
            target: Target::Node,
            scope_hoist: true,
            go_entries: None,
        }
    }

    pub fn entry_request(mut self, entry_asset_path: EntryRequest) -> Self {
        self.entry_requests.push(entry_asset_path);
        self
    }

    pub fn browserslist_query(mut self, browserslist_query: RcStr) -> Self {
        self.browserslist_query = browserslist_query;
        self
    }

    pub fn log_level(mut self, log_level: IssueSeverity) -> Self {
        self.log_level = log_level;
        self
    }

    pub fn show_all(mut self, show_all: bool) -> Self {
        self.show_all = show_all;
        self
    }

    pub fn log_detail(mut self, log_detail: bool) -> Self {
        self.log_detail = log_detail;
        self
    }

    pub fn source_maps_type(mut self, source_maps_type: Option<SourceMapType>) -> Self {
        self.source_maps_type = source_maps_type;
        self
    }

    pub fn minify(mut self, minify: bool) -> Self {
        self.minify = minify;
        self
    }

    pub fn scope_hoist(mut self, scope_hoist: bool) -> Self {
        self.scope_hoist = scope_hoist;
        self
    }

    pub fn target(mut self, target: Target) -> Self {
        self.target = target;
        self
    }

    pub fn go_entries(mut self, entries: Option<Arc<GoBuild>>) -> Self {
        self.go_entries = entries;
        self
    }

    /// The owning session keeps this root until compilation and shutdown have settled.
    pub(crate) fn start(self, tasks: &TurboTasks<Backend>, watch: bool) -> TaskId {
        let compilation = Arc::new(self);
        tasks.spawn_root_task::<(), _, _>(move || {
            let compilation = compilation.clone();
            async move {
                let result = compilation.run(watch).await;
                if watch {
                    if let Err(error) = result {
                        eprintln!("{error:#}");
                    }
                } else {
                    result?;
                }
                Ok(Vc::cell(()))
            }
        })
    }
    async fn run(&self, watch: bool) -> Result<()> {
        let wrapper_op = extract_effects_operation(build_internal(
            self.project_dir.clone(),
            self.root_dir.clone(),
            self.entry_requests.clone(),
            self.browserslist_query.clone(),
            self.source_maps_type,
            self.minify,
            self.target,
            self.scope_hoist,
            watch,
            self.go_entries.clone(),
        ));

        // Cancellation is transient state, so a cached successful graph can still carry
        // write effects after cancellation. Guard publication here, and let the graph
        // settle without applying those effects before the owning session stops the engine.
        tokio::select! {
            biased;
            _ = async {
                match &self.go_entries {
                    Some(build) => build.go_context.cancelled().await,
                    None => std::future::pending().await,
                }
            } => {
                // Let the shared graph settle without applying its effects. Stopping the
                // engine first could strand operations that still need to schedule tasks.
                let _ = wrapper_op.resolve().strongly_consistent().await;
                return Ok(());
            },
            result = read_strongly_consistent_and_apply_effects(wrapper_op, |e| e) => { result?; }
        }

        let issue_reporter: Vc<Box<dyn IssueReporter>> =
            Vc::upcast(ConsoleUi::new(TransientInstance::new(LogOptions {
                project_dir: PathBuf::from(&*self.project_dir),
                current_dir: current_dir().unwrap(),
                show_all: self.show_all,
                log_detail: self.log_detail,
                log_level: self.log_level,
            })));

        handle_issues(wrapper_op, issue_reporter, IssueSeverity::Error, None, None).await?;
        Ok(())
    }
}

#[turbo_tasks::function(operation, root)]
async fn extract_effects_operation(op: OperationVc<()>) -> Result<Vc<Effects>> {
    let _ = op.resolve().strongly_consistent().await?;
    Ok(take_effects(op).await?.cell())
}

fn minify_emit_options() -> [ResolvedVc<Box<dyn EmitOption>>; 2] {
    let ecma_opts = EcmascriptEmitOptions::builder()
        .preset_minify_optimal_size()
        .build();
    let css_opts = CssEmitOptions::builder().preset_minify().build();
    [
        ResolvedVc::upcast(ecma_opts.resolved_cell()),
        ResolvedVc::upcast(css_opts.resolved_cell()),
    ]
}

#[turbo_tasks::function(operation, root)]
async fn build_internal(
    project_dir: RcStr,
    root_dir: RcStr,
    entry_requests: Vec<EntryRequest>,
    browserslist_query: RcStr,
    source_maps_type: Option<SourceMapType>,
    minify: bool,
    target: Target,
    scope_hoist: bool,
    watch: bool,
    go_entries: Option<Arc<GoBuild>>,
) -> Result<()> {
    if watch && let Some(entries) = &go_entries {
        entries.start_watching().await?;
    }
    let output_root = output_fs(project_dir.clone()).root().await?.join("dist")?;
    let js_entries = entry_requests
        .into_iter()
        .filter(|entry| !matches!(entry, EntryRequest::Relative(path) if is_go_entry(path)))
        .collect();
    let js_assets = build_assets(
        project_dir,
        root_dir,
        js_entries,
        browserslist_query,
        source_maps_type,
        minify,
        target,
        scope_hoist,
        watch,
    );
    let go_assets = match go_entries {
        Some(entries) => crate::go::output_assets(entries, output_root),
        None => OutputAssets::empty(),
    };
    let all_assets = js_assets.concatenate(go_assets).await?;
    all_assets
        .iter()
        // Bound to their paths, so that they're written early, see `FileSystemPath::write_bound`.
        .map(async |asset| turbopack::emit_asset(**asset).as_side_effect().await)
        .try_join()
        .await?;
    Ok(())
}

#[turbo_tasks::function]
async fn build_assets(
    project_dir: RcStr,
    root_dir: RcStr,
    entry_requests: Vec<EntryRequest>,
    browserslist_query: RcStr,
    source_maps_type: Option<SourceMapType>,
    minify: bool,
    target: Target,
    scope_hoist: bool,
    watch: bool,
) -> Result<Vc<OutputAssets>> {
    if entry_requests.is_empty() {
        return Ok(OutputAssets::empty());
    }
    let output_fs = output_fs(project_dir.clone());
    const OUTPUT_DIR: &str = "dist";
    let project_relative = project_dir.strip_prefix(&*root_dir).unwrap();
    let project_relative: RcStr = project_relative
        .strip_prefix(MAIN_SEPARATOR)
        .unwrap_or(project_relative)
        .replace(MAIN_SEPARATOR, "/")
        .into();
    let project_fs = project_fs(
        root_dir.clone(),
        watch,
        join_path(project_relative.as_str(), OUTPUT_DIR)
            .unwrap()
            .into(),
    );
    let root_path = project_fs.root().owned().await?;
    let project_path = root_path.join(&project_relative)?;
    let build_output_root = output_fs.root().await?.join(OUTPUT_DIR)?;

    let node_env = NodeEnv::Production.cell();

    let build_output_root_to_root_path = project_path
        .join(OUTPUT_DIR)?
        .get_relative_path_to(&root_path)
        .context("Project path is in root path")?;

    let runtime_type = match *node_env.await? {
        NodeEnv::Development => RuntimeType::Development,
        NodeEnv::Production => RuntimeType::Production,
    };

    let compile_time_info =
        get_client_compile_time_info(browserslist_query.clone(), node_env, false);
    // Stop all processes once they are idle: a build doesn't need them anymore afterwards.
    let node_backend = child_process_backend(NodePoolOptions {
        idle_timeout: Duration::from_secs(10),
        min_idle: 0,
    });
    let execution_context = ExecutionContext::new(
        root_path.clone(),
        Vc::upcast(
            NodeJsChunkingContext::builder(
                project_path.clone(),
                build_output_root.clone(),
                build_output_root_to_root_path.clone(),
                build_output_root.clone(),
                build_output_root.clone(),
                build_output_root.clone(),
                Environment::new(ExecutionEnvironment::NodeJsLambda(
                    NodeJsEnvironment::default().resolved_cell(),
                ))
                .to_resolved()
                .await?,
                runtime_type,
            )
            // Shared by every build-time JS evaluation, each with its own module graph but all
            // emitting the same runtime chunk.
            .shared_runtime_chunk(true)
            .build(),
        ),
        load_env(root_path.clone()),
        node_backend,
    );

    let asset_context = get_client_asset_context(
        project_path.clone(),
        execution_context,
        compile_time_info,
        node_env,
        source_maps_type,
    );

    let entry_requests = entry_requests.into_iter().map(|r| match r {
        EntryRequest::Relative(p) => Request::relative(
            p.clone().into(),
            Default::default(),
            Default::default(),
            false,
        ),
        EntryRequest::Module(m, p) => Request::module(
            m.clone().into(),
            p.clone().into(),
            Default::default(),
            Default::default(),
        ),
    });

    let origin =
        PlainResolveOrigin::new(asset_context, project_fs.root().await?.join("_")?).await?;
    let resolve_options = origin.resolve_options();
    let asset_context = origin.asset_context();
    let origin_path = origin.origin_path();
    let project_dir = &project_dir;
    let entries = async move {
        entry_requests
            .map(|request_vc| {
                let origin_path = origin_path.clone();
                async move {
                    let ty = ReferenceType::Entry(EntryReferenceSubType::default());
                    let request = request_vc.await?;
                    asset_context
                        .resolve_asset(origin_path, request_vc, resolve_options, ty)
                        .await?
                        .first_module()
                        .await?
                        .with_context(|| {
                            format!(
                                "Unable to resolve entry {} from directory {}.",
                                request.request().unwrap(),
                                project_dir
                            )
                        })
                }
            })
            .try_join()
            .await
    }
    .instrument(tracing::info_span!("resolve entries"))
    .await?;

    let single_graph = SingleModuleGraph::new_with_entries(
        GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
            modules: entries.clone(),
            heuristics: EntryHeuristics::default(),
        }])
        .resolved_cell(),
        ModuleGraphOptions {
            include_binding_usage: true,
            // `compute_binding_usage_info(_, true)` below runs
            // `compute_side_effect_free_module_info`, which reads `side_effects` from
            // the graph node.
            include_side_effects: true,
            // Module merging (driven by `scope_hoist` in the chunking context below) reads
            // `is_mergeable` from the graph node and bails if absent.
            include_mergeable: scope_hoist,
            // `get_global_module_id_strategy` below reads each module's `ident_string` from the
            // graph node; collect it so it doesn't fan out a `to_string()` per module.
            include_ident_strings: true,
            ..Default::default()
        },
    );
    let mut module_graph = ModuleGraph::from_graphs(vec![single_graph], None);
    let binding_usage = compute_binding_usage_info(
        module_graph,
        /* remove_unused_imports */ true,
        /* drop_unused_module_data */ true,
    );
    let unused_references = binding_usage
        .connect()
        .unused_references()
        .to_resolved()
        .await?;
    module_graph = ModuleGraph::from_graphs(vec![single_graph], Some(binding_usage));
    let module_graph = module_graph.connect();
    let module_id_strategy = get_global_module_id_strategy(module_graph)
        .to_resolved()
        .await?;

    let chunking_context: Vc<Box<dyn ChunkingContext>> = match target {
        Target::Browser => {
            let mut builder = BrowserChunkingContext::builder(
                project_path,
                build_output_root.clone(),
                build_output_root_to_root_path,
                build_output_root.clone(),
                build_output_root.clone(),
                build_output_root.clone(),
                Environment::new(ExecutionEnvironment::Browser(
                    BrowserEnvironment {
                        dom: true,
                        web_worker: false,
                        service_worker: false,
                        browserslist_query: browserslist_query.clone(),
                    }
                    .resolved_cell(),
                ))
                .to_resolved()
                .await?,
                runtime_type,
            )
            .emitted_source_map_type(source_maps_type)
            .module_id_strategy(module_id_strategy)
            .export_usage(Some(binding_usage.connect().to_resolved().await?))
            .unused_references(unused_references)
            .current_chunk_method(CurrentChunkMethod::DocumentCurrentScript);

            if minify {
                builder = builder.emit_options(minify_emit_options());
            }

            match *node_env.await? {
                NodeEnv::Development => {}
                NodeEnv::Production => {
                    builder = builder
                        .chunking_config(
                            Vc::<EcmascriptChunkType>::default().to_resolved().await?,
                            ChunkingConfig {
                                min_chunk_size: 50_000,
                                max_chunk_count_per_group: 40,
                                max_merge_chunk_size: 200_000,
                                ..Default::default()
                            },
                        )
                        .chunking_config(
                            Vc::<CssChunkType>::default().to_resolved().await?,
                            ChunkingConfig {
                                max_merge_chunk_size: 100_000,
                                ..Default::default()
                            },
                        )
                        .chunk_content_hashing(ContentHashing::Direct { length: 13 })
                        .asset_content_hashing(ContentHashing::Direct { length: 13 })
                        .nested_async_availability(true)
                        .module_merging(scope_hoist);
                }
            }

            Vc::upcast(builder.build())
        }
        Target::Node => {
            let mut builder = NodeJsChunkingContext::builder(
                project_path,
                build_output_root.clone(),
                build_output_root_to_root_path,
                build_output_root.clone(),
                build_output_root.clone(),
                build_output_root.clone(),
                Environment::new(ExecutionEnvironment::NodeJsLambda(
                    NodeJsEnvironment::default().resolved_cell(),
                ))
                .to_resolved()
                .await?,
                runtime_type,
            )
            .emitted_source_map_type(source_maps_type)
            .module_id_strategy(module_id_strategy)
            .export_usage(Some(binding_usage.connect().to_resolved().await?))
            .unused_references(unused_references);

            if minify {
                builder = builder.emit_options(minify_emit_options());
            }

            match *node_env.await? {
                NodeEnv::Development => {}
                NodeEnv::Production => {
                    builder = builder
                        .chunking_config(
                            Vc::<EcmascriptChunkType>::default().to_resolved().await?,
                            ChunkingConfig {
                                min_chunk_size: 20_000,
                                max_chunk_count_per_group: 100,
                                max_merge_chunk_size: 100_000,
                                ..Default::default()
                            },
                        )
                        .chunking_config(
                            Vc::<CssChunkType>::default().to_resolved().await?,
                            ChunkingConfig {
                                max_merge_chunk_size: 100_000,
                                ..Default::default()
                            },
                        )
                        .module_merging(scope_hoist);
                }
            }

            Vc::upcast(builder.build())
        }
    };

    let entry_chunk_groups = entries
        .into_iter()
        .map(|entry_module| {
            let build_output_root = build_output_root.clone();

            async move {
                Ok(
                    if let Some(ecmascript) =
                        ResolvedVc::try_sidecast::<Box<dyn EvaluatableAsset>>(entry_module)
                    {
                        match target {
                            Target::Browser => chunking_context.evaluated_chunk_group_assets(
                                AssetIdent::from_path(
                                    build_output_root
                                        .join(ecmascript.ident().await?.path.file_stem().unwrap())?
                                        .with_extension("entry.js"),
                                )
                                .into_vc(),
                                ChunkGroupKey::Entry(
                                    [ResolvedVc::upcast(ecmascript)].into_iter().collect(),
                                ),
                                module_graph,
                                OutputAssets::empty(),
                                AvailabilityInfo::root(),
                            ),
                            Target::Node => OutputAssetsWithReferenced {
                                assets: ResolvedVc::cell(vec![
                                    chunking_context
                                        .entry_chunk_group(
                                            build_output_root
                                                .join(
                                                    ecmascript
                                                        .ident()
                                                        .await?
                                                        .path
                                                        .file_stem()
                                                        .unwrap(),
                                                )?
                                                .with_extension("entry.js"),
                                            ChunkGroupKey::Entry(vec![ResolvedVc::upcast(
                                                ecmascript,
                                            )]),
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
                        }
                    } else {
                        bail!(
                            "Entry module is not chunkable, so it can't be used to bootstrap the \
                             application"
                        )
                    },
                )
            }
        })
        .try_join()
        .await?;

    let all_assets = async move {
        let mut all_assets: FxHashSet<ResolvedVc<Box<dyn OutputAsset>>> = FxHashSet::default();
        for group in entry_chunk_groups {
            all_assets.extend(group.expand_all_assets().await?);
        }
        anyhow::Ok(all_assets)
    }
    .instrument(tracing::info_span!("list chunks"))
    .await?;

    Ok(Vc::cell(all_assets.into_iter().collect()))
}

pub async fn build(args: &BuildArguments, exit: &ExitHandler) -> Result<()> {
    let go_entries = crate::go::prepare(&args.common).await?;
    let NormalizedDirs {
        project_dir,
        root_dir,
    } = normalize_dirs(&args.common.dir, &args.common.root)?;

    let is_ci = std::env::var("CI").is_ok_and(|v| !v.is_empty());
    let is_short_session = !args.watch;

    let tt = if args.common.persistent_caching {
        let version_info = GitVersionInfo {
            describe: env!("VERGEN_GIT_DESCRIBE"),
            dirty: option_env!("CI").is_none_or(|v| v.is_empty())
                && env!("VERGEN_GIT_DIRTY") == "true",
        };
        let cache_dir = args
            .common
            .cache_dir
            .clone()
            .unwrap_or_else(|| PathBuf::from(&*project_dir).join(".turbopack/cache"));
        let (backing_storage, cache_state) = turbo_backing_storage(
            &cache_dir,
            &version_info,
            BackingStorageOptions {
                is_ci,
                is_short_session,
                skip_compaction: false,
            },
        )?;
        let storage_mode = if std::env::var("TURBO_ENGINE_READ_ONLY").is_ok() {
            StorageMode::ReadOnly
        } else if is_ci || is_short_session {
            StorageMode::ReadWriteOnShutdown
        } else {
            StorageMode::ReadWrite
        };
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                // Go validates external compiler snapshots and can invalidate stale task
                // results even in a one-shot build. Those retries need dependency links.
                dependency_tracking: args.watch || go_entries.is_some(),
                storage_mode: Some(storage_mode),
                ..Default::default()
            },
            backing_storage,
        ));
        if let StartupCacheState::Invalidated { reason_code } = cache_state {
            eprintln!(
                "warn  - Turbopack cache was invalidated{}",
                reason_code
                    .as_deref()
                    .map(|r| format!(": {r}"))
                    .unwrap_or_default()
            );
        }
        tt
    } else {
        TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                dependency_tracking: args.watch || go_entries.is_some(),
                storage_mode: None,
                ..Default::default()
            },
            noop_backing_storage(),
        ))
    };

    let go_entries = match go_entries {
        Some(entries) => Some(tt.run_once(async move { entries.connect().await }).await?),
        None => None,
    };

    let mut builder = TurbopackBuildBuilder::new(project_dir, root_dir)
        .go_entries(go_entries.clone())
        .log_detail(args.common.log_detail)
        .log_level(
            args.common
                .log_level
                .map_or(IssueSeverity::Warning, |l| l.0),
        )
        .source_maps_type(if args.no_sourcemap {
            None
        } else {
            Some(SourceMapType::Full)
        })
        .minify(!args.no_minify)
        .scope_hoist(!args.no_scope_hoist)
        .target(args.common.target.unwrap_or(Target::Node))
        .show_all(args.common.show_all);

    for entry in normalize_entries(&args.common.entries) {
        builder = builder.entry_request(EntryRequest::Relative(entry));
    }

    let task = builder.start(&tt, args.watch);
    let shutdown = register_shutdown(exit, tt.clone(), go_entries, Some(task));

    let result = if args.watch {
        std::future::pending().await
    } else {
        let tasks = tt.clone();
        tt.run_once(async move {
            tasks
                .wait_task_completion(task, ReadConsistency::Strong)
                .await
        })
        .await
    };

    shutdown.skip_persistence();
    if result.is_ok() {
        shutdown.cleanup().await;
        // Persist successful one-shot builds here, while the command still owns the engine.
        // Errors only cancel work and release watchers via the exit handler.
        tt.stop_and_wait().await;
    }

    // Intentionally leak this `Arc`. Otherwise we'll waste time during process exit performing a
    // ton of drop calls.
    if !args.force_memory_cleanup {
        forget(tt);
    }

    result
}

#[cfg(test)]
mod publication_tests {
    use std::{collections::BTreeMap, path::Path, time::Duration};

    use turbo_rcstr::rcstr;
    use turbo_tasks::{EffectsError, ReadRef};
    use turbo_tasks_fs::DiskFileSystem;

    use super::*;

    #[turbo_tasks::function(operation, root)]
    async fn source_fs(root: RcStr) -> Result<Vc<DiskFileSystem>> {
        let fs = project_fs(root, false, rcstr!("dist"))
            .to_resolved()
            .await?;
        let fs = ResolvedVc::try_downcast_type::<DiskFileSystem>(fs)
            .context("CLI project filesystem must be a disk filesystem")?;
        Ok(*fs)
    }

    fn compile(root: RcStr, target: Target) -> OperationVc<Effects> {
        extract_effects_operation(build_internal(
            root.clone(),
            root,
            vec![EntryRequest::Relative(rcstr!("./src/entry.js"))],
            rcstr!("last 1 Chrome versions"),
            None,
            false,
            target,
            false,
            false,
            None,
        ))
    }

    fn files(dir: &Path) -> Result<BTreeMap<PathBuf, Vec<u8>>> {
        fn visit(root: &Path, dir: &Path, files: &mut BTreeMap<PathBuf, Vec<u8>>) -> Result<()> {
            for entry in std::fs::read_dir(dir)? {
                let path = entry?.path();
                if path.is_dir() {
                    visit(root, &path, files)?;
                } else {
                    files.insert(path.strip_prefix(root)?.to_owned(), std::fs::read(path)?);
                }
            }
            Ok(())
        }
        let mut result = BTreeMap::new();
        visit(dir, dir, &mut result)?;
        Ok(result)
    }

    async fn run_entry(root: &Path) -> Result<String> {
        let output = tokio::time::timeout(
            Duration::from_secs(10),
            tokio::process::Command::new("node")
                .arg("-e")
                .arg(
                    "require(process.argv[1]); \
                     process.stdout.write(globalThis.__turbopack_publication)",
                )
                .arg(root.join("dist/entry.entry.js"))
                .current_dir(root)
                .kill_on_drop(true)
                .output(),
        )
        .await??;
        anyhow::ensure!(
            output.status.success(),
            "compiled entry failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(String::from_utf8(output.stdout)?)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn publication_keeps_newest_real_turbopack_output() {
        for target in [Target::Node, Target::Browser] {
            let dir = tempfile::tempdir().unwrap();
            let root = std::fs::canonicalize(dir.path()).unwrap();
            std::fs::create_dir(root.join("src")).unwrap();
            std::fs::write(
                root.join("src/entry.js"),
                include_str!("../../tests/fixtures/publication/src/entry.js"),
            )
            .unwrap();
            std::fs::write(
                root.join("src/version.js"),
                include_str!("../../tests/fixtures/publication/src/version.js"),
            )
            .unwrap();
            let tt = TurboTasks::new(TurboTasksBackend::new(
                BackendOptions {
                    storage_mode: None,
                    ..Default::default()
                },
                noop_backing_storage(),
            ));
            let result = tokio::time::timeout(
                Duration::from_secs(90),
                tt.run_once(async move {
                    let root_string: RcStr = root.to_str().unwrap().into();
                    let source_fs = source_fs(root_string.clone())
                        .read_strongly_consistent()
                        .await?;
                    let op = compile(root_string.clone(), target);
                    read_strongly_consistent_and_apply_effects(op, |e| e).await?;
                    let old_plan: ReadRef<Effects> = op.read_strongly_consistent().await?;
                    let old_files = files(&root.join("dist"))?;
                    if matches!(target, Target::Node) {
                        assert_eq!(run_entry(&root).await?, "PUBLICATION_OLD");
                    }

                    // Republishing an unchanged build is a no-op.
                    read_strongly_consistent_and_apply_effects(op, |e| e).await?;
                    assert_eq!(files(&root.join("dist"))?, old_files);

                    std::fs::write(
                        root.join("src/version.js"),
                        "export const version = 'PUBLICATION_NEW'\n",
                    )?;
                    source_fs.invalidate();
                    read_strongly_consistent_and_apply_effects(op, |e| e).await?;
                    let new_files = files(&root.join("dist"))?;
                    assert!(
                        new_files.values().any(|bytes| bytes
                            .windows(b"PUBLICATION_NEW".len())
                            .any(|part| part == b"PUBLICATION_NEW")),
                        "the compiler must really emit the changed source"
                    );
                    let changed_common = old_files
                        .iter()
                        .any(|(path, bytes)| new_files.get(path).is_some_and(|new| new != bytes));
                    eprintln!(
                        "publication target={target:?}: old_files={} new_files={} \
                         changed_common={changed_common}",
                        old_files.len(),
                        new_files.len()
                    );
                    if matches!(target, Target::Node) {
                        assert_eq!(run_entry(&root).await?, "PUBLICATION_NEW");
                        assert!(
                            changed_common,
                            "the Node build must exercise a mutable common output path"
                        );
                    }

                    // Publishing again validates against the current plan, so the edit stays.
                    read_strongly_consistent_and_apply_effects(op, |e| e).await?;
                    assert_eq!(files(&root.join("dist"))?, new_files);

                    // Applying the retained old plan directly bypasses publication. Its outputs
                    // were written early by their only writers, so it holds no content to
                    // restore them with: it asks to be retried and leaves the new output.
                    if changed_common {
                        let applied = old_plan.apply_for_testing().await;
                        assert!(
                            matches!(applied, Err(EffectsError::Retry { .. })),
                            "the old plan must not apply: {applied:?}"
                        );
                        assert_eq!(files(&root.join("dist"))?, new_files);
                    }
                    anyhow::Ok(())
                }),
            )
            .await;
            tt.stop_and_wait().await;
            result.unwrap().unwrap();
        }
    }
}
