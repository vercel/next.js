use std::{iter, process::ExitStatus, time::Duration};

use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use base64::Engine;
use bincode::{Decode, Encode};
use bytes::Bytes;
use futures_retry::{FutureRetry, RetryPolicy};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map as JsonMap, Value as JsonValue};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    Completion, FxIndexMap, OperationVc, PrettyPrintError, ResolvedVc, TryJoinIterExt, Vc,
    duration_span, parallel::available_parallelism,
    resolve_strongly_consistent_and_take_and_apply_effects,
};
use turbo_tasks_env::{EnvMap, ProcessEnv};
use turbo_tasks_fs::{File, FileContent, FileSystemPath, to_sys_path};
use turbopack_core::{
    asset::{Asset, AssetContent},
    changed::content_changed,
    chunk::{ChunkingContext, ChunkingContextExt, EvaluatableAsset, EvaluatableAssets},
    context::AssetContext,
    file_source::FileSource,
    ident::AssetIdent,
    issue::{Issue, IssueExt, IssueSource, IssueStage, StyledString},
    module::Module,
    module_graph::{
        GraphEntries, ModuleGraph,
        chunk_group_info::{ChunkGroupEntry, ChunkGroupKey, EntryHeuristics},
    },
    output::{OutputAsset, OutputAssets},
    reference_type::{InnerAssets, ReferenceType},
    source::Source,
    source_map::{GenerateSourceMap, SourceMapType},
    virtual_source::VirtualSource,
};

use crate::{
    AssetsForSourceMapping,
    backend::{CreatePoolOptions, NodeBackend},
    embed_js::embed_file_path,
    emit, emit_package_json,
    format::FormattingMode,
    internal_assets_for_source_mapping,
    source_map::StructuredError,
};

/// How the content of a source is passed to the evaluated JavaScript, see
/// [`EvaluateArg::SourceContent`].
#[turbo_tasks::task_input]
#[derive(Clone, Copy, Hash, Debug, PartialEq, Eq, Encode, Decode)]
pub enum SourceContentEncoding {
    /// A string. Content that isn't valid UTF-8 is an error.
    Text,
    /// A string, or `{ binary: <base64> }` for content that isn't valid UTF-8 (e.g. images), so
    /// that the JavaScript can pass a `Buffer` on instead.
    TextOrBinary,
}

/// An argument passed to the evaluated JavaScript.
///
/// All arguments of an evaluation are converted to JSON together and read strongly consistent
/// right before the evaluation runs.
#[turbo_tasks::task_input]
#[derive(Clone, Hash, Debug, PartialEq, Eq, Encode, Decode)]
pub enum EvaluateArg {
    Vc(ResolvedVc<JsonValue>),
    /// Passed as a string: A path relative to the evaluation working directory when both are on the
    /// same filesystem, otherwise an absolute system path (e.g. for an additional root).
    ///
    /// This is converted when the evaluation runs, and the converted arguments aren't persisted, so
    /// that machine-specific system paths aren't stored in the persistent cache.
    Path(FileSystemPath),
    /// The content of `source`, passed as described by `encoding`. When the source doesn't exist,
    /// the evaluation doesn't run and returns `None`.
    SourceContent {
        source: ResolvedVc<Box<dyn Source>>,
        encoding: SourceContentEncoding,
    },
    /// The full source map of `source`, parsed as JSON, or `null` when it has none. Read together
    /// with [`EvaluateArg::SourceContent`] so that the map matches the content.
    SourceMap(ResolvedVc<Box<dyn Source>>),
}

impl EvaluateArg {
    /// Returns `None` for the content of a source that doesn't exist.
    async fn to_json(&self, cwd: &FileSystemPath) -> Result<Option<JsonValue>> {
        Ok(Some(match self {
            Self::Vc(value) => value.owned().await?,
            Self::SourceContent { source, encoding } => {
                let AssetContent::File(file) = *source.content().await? else {
                    bail!("Only the content of file sources can be passed to an evaluation");
                };
                let FileContent::Content(file_content) = &*file.await? else {
                    return Ok(None);
                };
                let content = file_content.content();
                match (content.to_str(), encoding) {
                    (Ok(text), _) => text.into_owned().into(),
                    (Err(err), SourceContentEncoding::Text) => return Err(err),
                    (Err(_), SourceContentEncoding::TextOrBinary) => {
                        JsonValue::Object(JsonMap::from_iter(iter::once((
                            "binary".to_string(),
                            JsonValue::from(
                                base64::engine::general_purpose::STANDARD
                                    .encode(content.to_bytes()),
                            ),
                        ))))
                    }
                }
            }
            Self::SourceMap(source) => {
                let Some(generator) =
                    ResolvedVc::try_sidecast::<Box<dyn GenerateSourceMap>>(*source)
                else {
                    return Ok(Some(JsonValue::Null));
                };
                match &*generator.generate_source_map(SourceMapType::Full).await? {
                    FileContent::Content(file) => serde_json::from_str(&file.content().to_str()?)?,
                    FileContent::NotFound => JsonValue::Null,
                }
            }
            Self::Path(path) => {
                let path = if let Some(relative) = cwd.get_relative_path_to(path) {
                    // prefer to give the loader a relative path if we can, to reduce the risk of
                    // the webpack loader storing a absolute path in the output.
                    //
                    // this uses a unix-style `/`-separated path, but Node.js file APIs support both
                    // `/` and `\` on Windows.
                    relative.into_owned()
                } else {
                    // if the path is on another root, we must give the loader an absolute path
                    to_sys_path(path.clone())
                        .await?
                        .with_context(|| format!("{path} is not on a disk filesystem"))?
                        .into_os_string()
                        .into_string()
                        .map_err(|path| anyhow!("{path:?} is not valid UTF-8"))?
                };
                JsonValue::String(path)
            }
        }))
    }
}

/// The arguments of an evaluation, converted to JSON.
///
/// Not persisted: [`EvaluateArg::Path`] can convert to a machine-specific system path.
#[turbo_tasks::value(shared, serialization = "skip")]
enum EvaluatedArgs {
    Args(#[turbo_tasks(unsafe_ignore)] Vec<JsonValue>),
    /// An [`EvaluateArg::SourceContent`] refers to a source that doesn't exist.
    SourceNotFound,
}

/// Converts the arguments of an evaluation to JSON.
///
/// [`custom_evaluate`] reads this strongly consistent right before running the JavaScript, so that
/// the conversion has settled on the current state of everything the arguments are computed from.
/// The evaluation also depends on the files the JavaScript reads, which can include files that
/// arguments are computed from (e.g. a webpack loader resource, see
/// [`EvaluateArg::SourceContent`]). A change to such a file can therefore re-run the evaluation
/// directly, while an eventually consistent read of the arguments could still return the previous
/// values. For example, loaders that cache by the resource's mtime would then cache their output
/// for the previous content.
#[turbo_tasks::function(operation, root)]
async fn evaluated_args_operation(
    args: Vec<EvaluateArg>,
    cwd: FileSystemPath,
) -> Result<Vc<EvaluatedArgs>> {
    let args = args.iter().map(|arg| arg.to_json(&cwd)).try_join().await?;
    Ok(match args.into_iter().collect::<Option<Vec<_>>>() {
        Some(args) => EvaluatedArgs::Args(args),
        None => EvaluatedArgs::SourceNotFound,
    }
    .cell())
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum EvalJavaScriptOutgoingMessage<'a> {
    #[serde(rename_all = "camelCase")]
    Evaluate { args: &'a [JsonValue] },
    Result {
        id: u64,
        data: Option<JsonValue>,
        error: Option<String>,
    },
}

#[derive(Deserialize, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
enum EvalJavaScriptIncomingMessage {
    Info {
        data: JsonValue,
    },
    Request {
        id: u64,
        data: JsonValue,
    },
    End {
        data: Option<String>,
    },
    Error(StructuredError),
    /// Sent by a worker thread that is about to exit (e.g. a loader called
    /// `process.exit()`). Child processes report this by closing the IPC
    /// connection instead.
    Crash {
        message: String,
    },
}

#[cfg(all(test, feature = "process_pool", not(target_family = "wasm")))]
use crate::pool_stats::PoolStatsSnapshot;

#[turbo_tasks::value(
    cell = "new",
    serialization = "skip",
    evict = "last",
    eq = "manual",
    shared
)]
pub struct EvaluatePool {
    #[turbo_tasks(unsafe_ignore, debug_ignore)]
    pool: Box<dyn EvaluateOperation>,
    pub(crate) assets_for_source_mapping: ResolvedVc<AssetsForSourceMapping>,
    pub(crate) assets_root: FileSystemPath,
    project_dir: FileSystemPath,
}

impl EvaluatePool {
    #[cfg(any(feature = "process_pool", feature = "worker_pool"))]
    pub(crate) fn new(
        pool: Box<dyn EvaluateOperation>,
        assets_for_source_mapping: ResolvedVc<AssetsForSourceMapping>,
        assets_root: FileSystemPath,
        project_dir: FileSystemPath,
    ) -> Self {
        Self {
            pool,
            assets_for_source_mapping,
            assets_root,
            project_dir,
        }
    }

    pub(crate) async fn operation(&self) -> Result<Box<dyn Operation>> {
        self.pool.operation().await
    }

    #[cfg(all(test, feature = "process_pool", not(target_family = "wasm")))]
    pub(crate) fn stats(&self) -> PoolStatsSnapshot {
        self.pool.stats()
    }

    pub(crate) fn pre_warm(&self) {
        self.pool.pre_warm()
    }
}

#[async_trait::async_trait]
pub(crate) trait EvaluateOperation: Send + Sync {
    async fn operation(&self) -> Result<Box<dyn Operation>>;
    #[cfg(all(test, feature = "process_pool", not(target_family = "wasm")))]
    fn stats(&self) -> PoolStatsSnapshot;
    /// Eagerly spawn a Node.js worker so it's ready when the first [`Self::operation`] is called.
    /// The worker should go into the idle queue.
    ///
    /// If a worker request comes in while this is still initializing, it should wait on the bootup
    /// semaphore and will resume when the worker is ready.
    fn pre_warm(&self);
}

#[async_trait::async_trait]
pub(crate) trait Operation: Send {
    async fn recv(&mut self) -> Result<Bytes>;

    async fn send(&mut self, data: Bytes) -> Result<()>;

    async fn wait_or_kill(&mut self) -> Result<ExitStatus>;

    fn disallow_reuse(&mut self) -> ();

    fn release_concurrency_permit(&mut self) {}

    async fn acquire_concurrency_permit(&mut self) -> Result<()> {
        Ok(())
    }
}

#[turbo_tasks::value]
struct EmittedEvaluatePoolAssets {
    bootstrap: ResolvedVc<Box<dyn OutputAsset>>,
    output_root: FileSystemPath,
    entrypoint: FileSystemPath,
}

#[turbo_tasks::function(operation, root)]
async fn emit_evaluate_pool_assets_operation(
    entries: ResolvedVc<EvaluateEntries>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    module_graph: ResolvedVc<ModuleGraph>,
) -> Result<Vc<EmittedEvaluatePoolAssets>> {
    let EvaluateEntries {
        entries,
        main_entry_ident,
    } = &*entries.await?;

    let entrypoint = chunking_context
        .chunk_path(
            None,
            **main_entry_ident,
            Some(rcstr!("pool_entry")),
            rcstr!(".js"),
        )
        .owned()
        .await?;

    let bootstrap = chunking_context.root_entry_chunk_group_asset(
        entrypoint.clone(),
        ChunkGroupKey::Entry(entries.iter().cloned().map(ResolvedVc::upcast).collect()),
        *module_graph,
        OutputAssets::empty(),
        OutputAssets::empty(),
    );

    let output_root = chunking_context.output_root().owned().await?;
    emit_package_json(output_root.clone())?
        .as_side_effect()
        .await?;
    emit(bootstrap, output_root.clone())
        .as_side_effect()
        .await?;

    Ok(EmittedEvaluatePoolAssets {
        bootstrap: bootstrap.to_resolved().await?,
        output_root,
        entrypoint,
    }
    .cell())
}

#[turbo_tasks::function(operation, root, session_dependent)]
async fn create_evaluate_pool_assets_operation(
    entries: ResolvedVc<EvaluateEntries>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    module_graph: ResolvedVc<ModuleGraph>,
) -> Result<Vc<EmittedEvaluatePoolAssets>> {
    let operation = emit_evaluate_pool_assets_operation(entries, chunking_context, module_graph);
    // Apply the effects here (inside this producing task) via the bounded-retry helper, draining
    // them from the nested emit operation. Returning the serializable `EmittedEvaluatePoolAssets`
    // (rather than a `serialization = "skip"` wrapper carrying the effects) keeps this task's
    // output restorable from the persistent cache, so a warm restart does not re-run the
    // effect-producing tasks.
    //
    // HACK: applying effects from inside a task means they may get re-applied if this task is
    // invalidated. That's acceptable because the pool is created lazily; we can't move the
    // apply to a true top-level task without eagerly reading the operation.
    let assets = resolve_strongly_consistent_and_take_and_apply_effects(operation).await?;

    Ok(*assets)
}

#[turbo_tasks::task_input]
#[derive(Clone, Copy, Hash, Debug, PartialEq, Eq, Encode, Decode)]
pub(crate) enum EnvVarTracking {
    WholeEnvTracked,
    Untracked,
}

#[turbo_tasks::function(operation, root)]
/// Pass the file you cared as `runtime_entries` to invalidate and reload the
/// evaluated result automatically.
pub(crate) async fn get_evaluate_pool(
    entries: ResolvedVc<EvaluateEntries>,
    cwd: FileSystemPath,
    env: ResolvedVc<Box<dyn ProcessEnv>>,
    node_backend: ResolvedVc<Box<dyn NodeBackend>>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    module_graph: ResolvedVc<ModuleGraph>,
    additional_invalidation: ResolvedVc<Completion>,
    debug: bool,
    env_var_tracking: EnvVarTracking,
) -> Result<Vc<EvaluatePool>> {
    let assets_op = create_evaluate_pool_assets_operation(entries, chunking_context, module_graph);
    // Effects are applied inside `create_evaluate_pool_assets_operation`; a plain strongly
    // consistent read suffices here.
    let assets = assets_op.read_strongly_consistent().await?;

    let EmittedEvaluatePoolAssets {
        bootstrap,
        output_root,
        entrypoint,
    } = &*assets;

    let (Some(cwd), Some(entrypoint)) = (
        to_sys_path(cwd.clone()).await?,
        to_sys_path(entrypoint.clone()).await?,
    ) else {
        panic!("can only evaluate from a disk filesystem");
    };

    // Invalidate pool when code content changes
    content_changed(Vc::upcast(**bootstrap)).await?;
    let assets_for_source_mapping = internal_assets_for_source_mapping(
        **bootstrap,
        output_root.clone(),
        *chunking_context.emitted_source_map_type().await?,
    )
    .to_resolved()
    .await?;
    let env = match env_var_tracking {
        EnvVarTracking::WholeEnvTracked => env.read_all().await?,
        EnvVarTracking::Untracked => {
            // We always depend on some known env vars that are used by Node.js
            common_node_env(*env).await?;
            for name in ["FORCE_COLOR", "NO_COLOR", "OPENSSL_CONF", "TZ"] {
                env.read(name.into()).await?;
            }

            // INVALIDATION: In this mode, only the Node.js environment variables tracked above
            // should invalidate the pool, not changes to unrelated environment variables.
            env.read_all().untracked().await?
        }
    };

    let node_backend = node_backend.into_trait_ref().await?;
    let pool = node_backend
        .create_pool(CreatePoolOptions {
            cwd,
            entrypoint,
            env: env.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            assets_for_source_mapping,
            assets_root: output_root.clone(),
            project_dir: chunking_context.root_path().owned().await?,
            concurrency: available_parallelism().map_or(1, |v| v.get()),
            debug,
        })
        .await?;
    pool.pre_warm();
    additional_invalidation.await?;
    Ok(pool.cell())
}

#[turbo_tasks::function]
async fn common_node_env(env: Vc<Box<dyn ProcessEnv>>) -> Result<Vc<EnvMap>> {
    let mut filtered = FxIndexMap::default();
    let env = env.read_all().await?;
    for (key, value) in &*env {
        let uppercase = key.to_uppercase();
        for filter in &["NODE_", "UV_", "SSL_"] {
            if uppercase.starts_with(filter) {
                filtered.insert(key.clone(), value.clone());
                break;
            }
        }
    }
    Ok(Vc::cell(filtered.into()))
}

/// The worker an operation was running on exited, or was terminated, before the operation
/// finished.
///
/// Before the evaluate message was sent to the worker, nothing reached it, so [`custom_evaluate`]
/// retries the operation on another worker. Afterwards the evaluated code may already have run
/// partly, so the operation is not replayed: it fails with an issue instead.
#[derive(Debug)]
pub(crate) struct WorkerExitedError;

impl std::fmt::Display for WorkerExitedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "The worker thread exited, or was terminated, before the task finished"
        )
    }
}

impl std::error::Error for WorkerExitedError {}

impl WorkerExitedError {
    /// Whether there is a [`WorkerExitedError`] anywhere in the cause chain of `err`.
    fn is_in(err: &anyhow::Error) -> bool {
        err.chain().any(|cause| cause.is::<Self>())
    }
}

struct PoolErrorHandler;

/// Number of attempts before we start slowing down the retry.
const MAX_FAST_ATTEMPTS: usize = 5;
/// Total number of attempts.
const MAX_ATTEMPTS: usize = MAX_FAST_ATTEMPTS * 2;

impl futures_retry::ErrorHandler<anyhow::Error> for PoolErrorHandler {
    type OutError = anyhow::Error;

    fn handle(&mut self, attempt: usize, err: anyhow::Error) -> RetryPolicy<Self::OutError> {
        // A worker that exited is retried too: this only handles errors from before the evaluate
        // message was sent, so nothing reached that worker.
        if attempt >= MAX_ATTEMPTS {
            RetryPolicy::ForwardError(err)
        } else if attempt >= MAX_FAST_ATTEMPTS {
            RetryPolicy::WaitRetry(Duration::from_secs(1))
        } else {
            RetryPolicy::Repeat
        }
    }
}

pub(crate) trait EvaluateContext {
    type InfoMessage: DeserializeOwned;
    type RequestMessage: DeserializeOwned;
    type ResponseMessage: Serialize;
    type State: Default;
    /// Additional Rust-side output returned from [`custom_evaluate`] alongside the JS result
    /// (e.g. `ResolvedVc`s collected during IPC that shouldn't round-trip through JSON).
    type Output: Default;

    fn pool(&self) -> OperationVc<EvaluatePool>;
    fn keep_alive(&self) -> bool {
        false
    }
    fn args(&self) -> &[EvaluateArg];
    fn cwd(&self) -> Vc<FileSystemPath>;
    /// Called right before the evaluation is sent to the Node.js process.
    fn evaluation_started(&self, _state: &mut Self::State) {}
    fn emit_error(
        &self,
        error: StructuredError,
        pool: &EvaluatePool,
    ) -> impl Future<Output = Result<()>> + Send;
    fn info(
        &self,
        state: &mut Self::State,
        data: Self::InfoMessage,
        pool: &EvaluatePool,
    ) -> impl Future<Output = Result<()>> + Send;
    fn request(
        &self,
        state: &mut Self::State,
        data: Self::RequestMessage,
        pool: &EvaluatePool,
    ) -> impl Future<Output = Result<Self::ResponseMessage>> + Send;
    /// Whether to temporarily release the pool's concurrency permit while handling `request`.
    ///
    /// Requests that can evaluate modules on the same pool (such as webpack's `importModule`)
    /// must release the permit while waiting for the nested evaluation so they cannot deadlock
    /// when all concurrency permits are held by outer requests.
    fn releases_concurrency_permit_for_request(&self, _request: &Self::RequestMessage) -> bool {
        false
    }
    fn finish(
        &self,
        state: Self::State,
        pool: &EvaluatePool,
    ) -> impl Future<Output = Result<Self::Output>> + Send;

    /// Optional human-readable prefix describing *what was being evaluated*,
    /// included verbatim in the message of the synthetic [`StructuredError`]
    /// emitted when the Node.js subprocess crashes mid-evaluation. For
    /// webpack-loader evaluations this is the loader chain ("loaders
    /// [foo, bar]"). The default returns `None`.
    fn crash_context_prefix(&self) -> Option<RcStr> {
        None
    }
}

pub(crate) async fn custom_evaluate<C: EvaluateContext>(
    evaluate_context: C,
) -> Result<(Option<RcStr>, C::Output)> {
    let cwd = evaluate_context.cwd().owned().await?;
    let args_op = evaluated_args_operation(evaluate_context.args().to_vec(), cwd);
    // Read this strongly consistent, see `evaluated_args_operation`.
    let args = args_op.read_strongly_consistent().await?;
    let EvaluatedArgs::Args(args) = &*args else {
        return Ok((None, C::Output::default()));
    };

    let pool_op = evaluate_context.pool();
    let mut state = Default::default();

    // Read this strongly consistent, since we don't want to run inconsistent
    // node.js code.
    let pool = pool_op.read_strongly_consistent().await?;
    // Assume this is a one-off operation, so we can kill the process
    // TODO use a better way to decide that.
    let kill = !evaluate_context.keep_alive();

    evaluate_context.evaluation_started(&mut state);
    // Workers in the pool could be in a bad state that we didn't detect yet.
    // The bad state might even be unnoticeable until we actually send the job to the
    // worker. So we retry picking workers from the pools until we succeed
    // sending the job.

    let evaluate_message = Bytes::from(serde_json::to_vec(
        &EvalJavaScriptOutgoingMessage::Evaluate { args },
    )?);
    let evaluation = FutureRetry::new(
        async || start_evaluation(pool.operation().await?, evaluate_message.clone()).await,
        PoolErrorHandler,
    )
    .await;
    let mut evaluation = match evaluation {
        Ok((evaluation, _)) => evaluation,
        Err((err, _)) => {
            if WorkerExitedError::is_in(&err) {
                // The attempts ran out, and the last one got a worker that exited before the
                // evaluate message reached it. Fail like an operation whose worker exits while it
                // runs.
                emit_operation_failure(&evaluate_context, &err, &pool).await?;
                return Ok((None, C::Output::default()));
            }
            return Err(err);
        }
    };

    let result = pull_operation(&mut evaluation, &pool, &evaluate_context, &mut state).await?;

    let output = evaluate_context.finish(state, &pool).await?;

    if kill {
        evaluation.operation.wait_or_kill().await?;
    }

    Ok((result.map(RcStr::from), output))
}

#[turbo_tasks::value]
pub struct EvaluateEntries {
    entries: Vec<ResolvedVc<Box<dyn EvaluatableAsset + 'static>>>,
    main_entry_ident: ResolvedVc<AssetIdent>,
}

#[turbo_tasks::value_impl]
impl EvaluateEntries {
    #[turbo_tasks::function]
    pub async fn graph_entries(self: Vc<Self>) -> Result<Vc<GraphEntries>> {
        Ok(
            GraphEntries::from_chunk_groups(vec![ChunkGroupEntry::Entry {
                modules: self
                    .await?
                    .entries
                    .iter()
                    .cloned()
                    .map(ResolvedVc::upcast)
                    .collect(),
                heuristics: EntryHeuristics::default(),
            }])
            .cell(),
        )
    }
}

#[turbo_tasks::function]
pub async fn get_evaluate_entries(
    module_asset: ResolvedVc<Box<dyn Module>>,
    asset_context: ResolvedVc<Box<dyn AssetContext>>,
    node_backend: ResolvedVc<Box<dyn NodeBackend>>,
    runtime_entries: Option<ResolvedVc<EvaluatableAssets>>,
) -> Result<Vc<EvaluateEntries>> {
    let node_backend = node_backend.into_trait_ref().await?;
    let runtime_module_path = node_backend.runtime_module_path();

    let runtime_asset = asset_context
        .process(
            Vc::upcast(FileSource::new(
                embed_file_path(runtime_module_path).owned().await?,
            )),
            ReferenceType::Internal(InnerAssets::empty().to_resolved().await?),
        )
        .module()
        .to_resolved()
        .await?;

    let entry_module = asset_context
        .process(
            Vc::upcast(VirtualSource::new(
                runtime_asset.ident().await?.path.join("evaluate.js")?,
                AssetContent::file(
                    FileContent::Content(File::from(
                        "import {run} from 'RUNTIME'; run(() => import('INNER'))",
                    ))
                    .cell(),
                ),
            )),
            ReferenceType::Internal(ResolvedVc::cell(
                [
                    (rcstr!("INNER"), module_asset),
                    (rcstr!("RUNTIME"), runtime_asset),
                ]
                .into(),
            )),
        )
        .module()
        .to_resolved()
        .await?;

    let runtime_entries = {
        let mut entries = vec![];
        let global_module_path = node_backend.globals_module_path();

        let globals_module = asset_context
            .process(
                Vc::upcast(FileSource::new(
                    embed_file_path(global_module_path).owned().await?,
                )),
                ReferenceType::Internal(InnerAssets::empty().to_resolved().await?),
            )
            .module();

        let Some(globals_module) = ResolvedVc::try_sidecast::<Box<dyn EvaluatableAsset>>(
            globals_module.to_resolved().await?,
        ) else {
            bail!("Internal module is not evaluatable");
        };

        entries.push(globals_module);

        if let Some(runtime_entries) = runtime_entries {
            for &entry in &*runtime_entries.await? {
                entries.push(entry)
            }
        }
        entries
    };

    Ok(EvaluateEntries {
        entries: runtime_entries
            .iter()
            .copied()
            .chain(iter::once(ResolvedVc::try_downcast(entry_module).unwrap()))
            .collect(),
        main_entry_ident: module_asset.ident().to_resolved().await?,
    }
    .cell())
}

/// Pass the file you cared as `runtime_entries` to invalidate and reload the
/// evaluated result automatically.
#[turbo_tasks::function]
pub async fn evaluate(
    entries: ResolvedVc<EvaluateEntries>,
    cwd: FileSystemPath,
    env: ResolvedVc<Box<dyn ProcessEnv>>,
    node_backend: ResolvedVc<Box<dyn NodeBackend>>,
    context_source_for_issue: ResolvedVc<Box<dyn Source>>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    module_graph: ResolvedVc<ModuleGraph>,
    args: Vec<EvaluateArg>,
    additional_invalidation: ResolvedVc<Completion>,
    debug: bool,
) -> Result<Vc<Option<RcStr>>> {
    let (result, ()) = custom_evaluate(BasicEvaluateContext {
        entries,
        cwd,
        env,
        node_backend,
        context_source_for_issue,
        chunking_context,
        module_graph,
        args,
        additional_invalidation,
        debug,
    })
    .await?;
    Ok(Vc::cell(result))
}

/// Emits an issue for a Node.js process or worker thread that stopped before
/// sending a response, with whatever diagnostic context is available.
async fn emit_crash<T: EvaluateContext>(
    evaluate_context: &T,
    pool: &EvaluatePool,
    reason: &str,
) -> Result<()> {
    emit_stopped(evaluate_context, pool, "Node.js subprocess crashed", reason).await
}

/// Reports an operation whose Node.js subprocess crashed or whose worker thread exited (or that
/// failed with some other IPC error) before it sent a response. Converts it into a synthesized
/// issue with whatever diagnostic context the pool managed to capture, so the user sees a real
/// error message instead of an internal turbo-tasks execution-failed cascade.
async fn emit_operation_failure<T: EvaluateContext>(
    evaluate_context: &T,
    err: &anyhow::Error,
    pool: &EvaluatePool,
) -> Result<()> {
    let runtime = if WorkerExitedError::is_in(err) {
        "Node.js worker thread exited"
    } else {
        "Node.js subprocess crashed"
    };
    emit_stopped(
        evaluate_context,
        pool,
        runtime,
        &PrettyPrintError(err).to_string(),
    )
    .await
}

/// Emits the issue for [`emit_crash`] and [`emit_operation_failure`]: `{runtime} while evaluating
/// …: {reason}`.
async fn emit_stopped<T: EvaluateContext>(
    evaluate_context: &T,
    pool: &EvaluatePool,
    runtime: &str,
    reason: &str,
) -> Result<()> {
    let message = match evaluate_context.crash_context_prefix() {
        Some(prefix) => format!("{runtime} while evaluating {prefix}: {reason}"),
        None => format!("{runtime} while evaluating: {reason}"),
    };
    let synthetic = StructuredError::from_message("Error".to_string(), message);
    evaluate_context.emit_error(synthetic, pool).await
}

/// The outcome of [`send_reply`].
#[derive(Debug)]
enum ReplySent {
    Sent,
    /// The worker exited, so the reply couldn't be sent.
    WorkerExited(anyhow::Error),
}

/// Sends the reply to a request from the evaluated code. Other send errors than a
/// [`WorkerExitedError`] are returned as errors.
async fn send_reply(operation: &mut dyn Operation, reply: Bytes) -> Result<ReplySent> {
    match operation.send(reply).await {
        Ok(()) => Ok(ReplySent::Sent),
        Err(err) if WorkerExitedError::is_in(&err) => Ok(ReplySent::WorkerExited(err)),
        Err(err) => Err(err),
    }
}

/// An evaluation that is being sent to a worker, or that runs in it. Unless the worker's evaluation
/// ended, the worker isn't reused once this is dropped: it could have received part of the evaluate
/// message, still be running the evaluation, or wait for the reply to a request, and later
/// evaluations sent to it would wait behind it or receive its messages.
pub(crate) struct EvaluationInFlight {
    operation: Box<dyn Operation>,
    /// Whether the worker's reuse was decided: its evaluation ended, or its reuse was disallowed.
    settled: bool,
}

impl EvaluationInFlight {
    /// Disallows the reuse of the worker.
    fn discard(&mut self) {
        self.operation.disallow_reuse();
        self.settled = true;
    }
}

impl Drop for EvaluationInFlight {
    fn drop(&mut self) {
        if !self.settled {
            self.operation.disallow_reuse();
        }
    }
}

/// Sends the evaluate message to the operation's worker.
pub(crate) async fn start_evaluation(
    operation: Box<dyn Operation>,
    evaluate_message: Bytes,
) -> Result<EvaluationInFlight> {
    let mut evaluation = EvaluationInFlight {
        operation,
        settled: false,
    };
    evaluation.operation.send(evaluate_message).await?;
    Ok(evaluation)
}

/// Repeatedly pulls from the Operation until we receive a
/// value/error/end.
///
/// The worker is reused when it sent the end of its evaluation. After an error or a crash, its
/// reuse is disallowed. When this returns an error or is canceled, the worker isn't reused once the
/// evaluation is dropped.
pub(crate) async fn pull_operation<T: EvaluateContext>(
    evaluation: &mut EvaluationInFlight,
    pool: &EvaluatePool,
    evaluate_context: &T,
    state: &mut T::State,
) -> Result<Option<String>> {
    let _guard = duration_span!("Node.js evaluation", blocking = false);

    loop {
        let recv_result = evaluation.operation.recv().await;
        let bytes = match recv_result {
            Ok(bytes) => bytes,
            Err(err) => {
                emit_operation_failure(evaluate_context, &err, pool).await?;
                evaluation.discard();
                return Ok(None);
            }
        };
        let message = serde_json::from_slice(&bytes)?;

        match message {
            EvalJavaScriptIncomingMessage::Error(error) => {
                evaluate_context.emit_error(error, pool).await?;
                // Do not reuse the process in case of error
                evaluation.discard();
                // Issue emitted, we want to break but don't want to return an error
                return Ok(None);
            }
            EvalJavaScriptIncomingMessage::Crash { message } => {
                emit_crash(evaluate_context, pool, &message).await?;
                evaluation.discard();
                return Ok(None);
            }
            EvalJavaScriptIncomingMessage::End { data } => {
                evaluation.settled = true;
                return Ok(data);
            }
            EvalJavaScriptIncomingMessage::Info { data } => {
                evaluate_context
                    .info(state, serde_json::from_value(data)?, pool)
                    .await?;
            }
            EvalJavaScriptIncomingMessage::Request { id, data } => {
                let request: T::RequestMessage = serde_json::from_value(data)?;
                let release_permit =
                    evaluate_context.releases_concurrency_permit_for_request(&request);
                if release_permit {
                    evaluation.operation.release_concurrency_permit();
                }
                let request_result = evaluate_context.request(state, request, pool).await;
                if release_permit {
                    evaluation.operation.acquire_concurrency_permit().await?;
                }
                let reply = match request_result {
                    Ok(response) => EvalJavaScriptOutgoingMessage::Result {
                        id,
                        error: None,
                        data: Some(serde_json::to_value(response)?),
                    },
                    Err(e) => EvalJavaScriptOutgoingMessage::Result {
                        id,
                        error: Some(PrettyPrintError(&e).to_string()),
                        data: None,
                    },
                };
                let reply = Bytes::from(serde_json::to_vec(&reply)?);
                if let ReplySent::WorkerExited(err) =
                    send_reply(&mut *evaluation.operation, reply).await?
                {
                    // The worker exited while we answered its request: fail like a receive.
                    emit_operation_failure(evaluate_context, &err, pool).await?;
                    evaluation.discard();
                    return Ok(None);
                }
            }
        }
    }
}

struct BasicEvaluateContext {
    entries: ResolvedVc<EvaluateEntries>,
    cwd: FileSystemPath,
    env: ResolvedVc<Box<dyn ProcessEnv>>,
    node_backend: ResolvedVc<Box<dyn NodeBackend>>,
    context_source_for_issue: ResolvedVc<Box<dyn Source>>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    module_graph: ResolvedVc<ModuleGraph>,
    args: Vec<EvaluateArg>,
    additional_invalidation: ResolvedVc<Completion>,
    debug: bool,
}

impl EvaluateContext for BasicEvaluateContext {
    type InfoMessage = ();
    type RequestMessage = ();
    type ResponseMessage = ();
    type State = ();
    type Output = ();

    fn pool(&self) -> OperationVc<EvaluatePool> {
        get_evaluate_pool(
            self.entries,
            self.cwd.clone(),
            self.env,
            self.node_backend,
            self.chunking_context,
            self.module_graph,
            self.additional_invalidation,
            self.debug,
            EnvVarTracking::WholeEnvTracked,
        )
    }

    fn args(&self) -> &[EvaluateArg] {
        &self.args
    }

    fn cwd(&self) -> Vc<turbo_tasks_fs::FileSystemPath> {
        self.cwd.clone().cell()
    }

    fn keep_alive(&self) -> bool {
        !self.args.is_empty()
    }

    async fn emit_error(&self, error: StructuredError, pool: &EvaluatePool) -> Result<()> {
        EvaluationIssue {
            error,
            source: IssueSource::from_source_only(self.context_source_for_issue),
            assets_for_source_mapping: pool.assets_for_source_mapping,
            assets_root: pool.assets_root.clone(),
            root_path: self.chunking_context.root_path().owned().await?,
            detail: None,
        }
        .resolved_cell()
        .emit();
        Ok(())
    }

    async fn info(
        &self,
        _state: &mut Self::State,
        _data: Self::InfoMessage,
        _pool: &EvaluatePool,
    ) -> Result<()> {
        bail!("BasicEvaluateContext does not support info messages")
    }

    async fn request(
        &self,
        _state: &mut Self::State,
        _data: Self::RequestMessage,
        _pool: &EvaluatePool,
    ) -> Result<Self::ResponseMessage> {
        bail!("BasicEvaluateContext does not support request messages")
    }

    async fn finish(&self, _state: Self::State, _pool: &EvaluatePool) -> Result<()> {
        Ok(())
    }
}

/// An issue that occurred while evaluating node code.
#[turbo_tasks::value(shared)]
pub(crate) struct EvaluationIssue {
    pub(crate) source: IssueSource,
    pub(crate) error: StructuredError,
    pub(crate) assets_for_source_mapping: ResolvedVc<AssetsForSourceMapping>,
    pub(crate) assets_root: FileSystemPath,
    pub(crate) root_path: FileSystemPath,
    /// Optional extra context shown only when log details are enabled — e.g.
    /// the loader chain that was running when a webpack-loader subprocess
    /// errored.
    pub(crate) detail: Option<RcStr>,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for EvaluationIssue {
    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!("Error evaluating Node.js code")))
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Transform
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        self.source.file_path().await
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(
            self.error
                .print(
                    *self.assets_for_source_mapping,
                    self.assets_root.clone(),
                    self.root_path.clone(),
                    FormattingMode::Plain,
                )
                .await?
                .into(),
        )))
    }

    async fn detail(&self) -> Result<Option<StyledString>> {
        Ok(self.detail.clone().map(StyledString::Text))
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.source)
    }
}

#[cfg(test)]
mod tests {
    use std::{
        process::ExitStatus,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
    };

    use anyhow::{Result, anyhow};
    use bytes::Bytes;
    use futures_retry::{ErrorHandler, RetryPolicy};

    use super::{
        EvalJavaScriptOutgoingMessage, MAX_ATTEMPTS, Operation, PoolErrorHandler, ReplySent,
        WorkerExitedError, send_reply, start_evaluation,
    };

    fn worker_exited() -> anyhow::Error {
        anyhow::Error::new(WorkerExitedError).context("failed to send message to worker")
    }

    #[test]
    fn a_worker_that_exited_before_the_evaluate_message_is_retried() {
        assert!(matches!(
            PoolErrorHandler.handle(1, worker_exited()),
            RetryPolicy::Repeat
        ));
        // Like other errors, e.g. a worker that was already broken before it was used.
        assert!(matches!(
            PoolErrorHandler.handle(1, anyhow!("the process died before it was used")),
            RetryPolicy::Repeat
        ));
    }

    #[test]
    fn retrying_a_worker_that_exited_is_bounded() {
        let RetryPolicy::ForwardError(err) = PoolErrorHandler.handle(MAX_ATTEMPTS, worker_exited())
        else {
            panic!("the last attempt should forward the error");
        };
        assert!(WorkerExitedError::is_in(&err));
    }

    /// An operation whose sends fail with the given error, recording the sent messages.
    struct FailingSend {
        error: Option<fn() -> anyhow::Error>,
        sent: Vec<Bytes>,
    }

    #[async_trait::async_trait]
    impl Operation for FailingSend {
        async fn recv(&mut self) -> Result<Bytes> {
            unreachable!()
        }

        async fn send(&mut self, data: Bytes) -> Result<()> {
            match self.error {
                Some(error) => Err(error()),
                None => {
                    self.sent.push(data);
                    Ok(())
                }
            }
        }

        async fn wait_or_kill(&mut self) -> Result<ExitStatus> {
            unreachable!()
        }

        fn disallow_reuse(&mut self) {
            unreachable!()
        }
    }

    fn reply(error: Option<&str>) -> Bytes {
        Bytes::from(
            serde_json::to_vec(&EvalJavaScriptOutgoingMessage::Result {
                id: 1,
                data: error.is_none().then(|| serde_json::json!("resolved")),
                error: error.map(str::to_string),
            })
            .unwrap(),
        )
    }

    #[tokio::test]
    async fn a_reply_to_a_worker_that_exited_reports_the_exit() {
        // Both the response to a request and its error response.
        for reply in [reply(None), reply(Some("cannot resolve"))] {
            let mut operation = FailingSend {
                error: Some(worker_exited),
                sent: Vec::new(),
            };
            let ReplySent::WorkerExited(err) = send_reply(&mut operation, reply).await.unwrap()
            else {
                panic!("the exit should be reported");
            };
            assert!(WorkerExitedError::is_in(&err));
        }
    }

    #[tokio::test]
    async fn other_reply_errors_are_returned() {
        let mut operation = FailingSend {
            error: Some(|| anyhow!("the process crashed")),
            sent: Vec::new(),
        };
        let err = send_reply(&mut operation, reply(None)).await.unwrap_err();
        assert!(!WorkerExitedError::is_in(&err));
    }

    /// An operation whose send never completes, recording whether its worker's reuse was
    /// disallowed.
    struct PendingSend {
        reuse_disallowed: Arc<AtomicBool>,
    }

    #[async_trait::async_trait]
    impl Operation for PendingSend {
        async fn recv(&mut self) -> Result<Bytes> {
            unreachable!()
        }

        async fn send(&mut self, _data: Bytes) -> Result<()> {
            std::future::pending().await
        }

        async fn wait_or_kill(&mut self) -> Result<ExitStatus> {
            unreachable!()
        }

        fn disallow_reuse(&mut self) {
            self.reuse_disallowed.store(true, Ordering::SeqCst);
        }
    }

    /// When the evaluation is dropped while the evaluate message is sent, the worker could have
    /// received part of it, so it isn't reused.
    #[tokio::test]
    async fn an_evaluation_dropped_while_it_is_sent_disallows_reuse() {
        let reuse_disallowed = Arc::default();
        let operation = Box::new(PendingSend {
            reuse_disallowed: Arc::clone(&reuse_disallowed),
        });
        let mut start = Box::pin(start_evaluation(operation, Bytes::new()));
        assert!(futures::poll!(start.as_mut()).is_pending());
        assert!(!reuse_disallowed.load(Ordering::SeqCst));
        drop(start);
        assert!(reuse_disallowed.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_reply_is_sent() {
        let mut operation = FailingSend {
            error: None,
            sent: Vec::new(),
        };
        assert!(matches!(
            send_reply(&mut operation, reply(None)).await.unwrap(),
            ReplySent::Sent
        ));
        assert_eq!(operation.sent, [reply(None)]);
    }
}
