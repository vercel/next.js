use std::{
    mem::take,
    path::{Component, Path},
    time::SystemTime,
};

use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use base64::Engine;
use bincode::{Decode, Encode};
use either::Either;
use futures::try_join;
use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};
use serde_json::{Value as JsonValue, json};
use tracing::Instrument;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    Completion, Completions, OperationVc, ReadRef, ResolvedVc, TryFlatJoinIterExt, TryJoinIterExt,
    ValueToString, ValueToStringRef, Vc,
};
use turbo_tasks_env::ProcessEnv;
use turbo_tasks_fs::{
    CompletionWithTimestamps, DirectoryContent, DirectoryEntry, DiskFileSystem, File, FileContent,
    FileSystemEntryType, FileSystemPath, RealPathErrorType,
    glob::{Glob, GlobOptions},
    json::parse_json_with_source_context,
    may_have_changed_since,
    rope::Rope,
    system_time_to_nanos, to_sys_path,
};
use turbo_unix_path::sys_to_unix;
use turbopack_core::{
    asset::{Asset, AssetContent},
    changed::any_source_content_changed_of_module,
    chunk::{ChunkingContext, ChunkingContextExt, EvaluatableAsset},
    context::{AssetContext, ProcessResult},
    emitted_output::{
        EmittedFile, EmittedFilesLocation, EmittedOutputAsset, emitted_files_output_assets,
    },
    file_source::FileSource,
    ident::{AssetIdent, is_redundant_rename},
    issue::{Issue, IssueExt, IssueSeverity, IssueSource, IssueStage, StyledString},
    module::Module,
    module_graph::{
        ModuleGraph, ModuleGraphOptions, SingleModuleGraph,
        chunk_group_info::{ChunkGroupEntry, ChunkGroupKey, EntryHeuristics},
    },
    output::{
        ExpandOutputAssetsInput, OutputAsset, OutputAssets, OutputAssetsReference,
        OutputAssetsWithReferenced, expand_output_assets,
    },
    reference_type::{EcmaScriptModulesReferenceSubType, InnerAssets, ReferenceType},
    resolve::{
        ResolveErrorMode,
        node::{node_cjs_resolve_options, node_esm_resolve_options},
        options::{ConditionValue, ResolveInPackage, ResolveIntoPackage, ResolveOptions},
        origin::PlainResolveOrigin,
        parse::Request,
        pattern::Pattern,
        resolve,
    },
    source::Source,
    source_map::{GenerateSourceMap, SourceMapType, utils::resolve_source_map_sources},
    source_transform::SourceTransform,
};
use turbopack_resolve::{
    ecmascript::{esm_resolve, get_condition_maps},
    resolve::resolve_options,
    resolve_options_context::ResolveOptionsContext,
};

use crate::{
    AssetsForSourceMapping,
    backend::NodeBackend,
    debug::should_debug,
    embed_js::embed_file_path,
    evaluate::{
        EnvVarTracking, EvaluateArg, EvaluateContext, EvaluateEntries, EvaluatePool,
        EvaluationIssue, SourceContentEncoding, custom_evaluate, get_evaluate_entries,
        get_evaluate_pool,
    },
    execution_context::ExecutionContext,
    format::FormattingMode,
    source_map::{StackFrame, StructuredError},
    transforms::util::{BytesBase64, LoaderEmittedAsset, loader_emitted_assets_to_files},
};

// Webpack parses uncached .js and .mjs build dependencies as ESM. Turbopack's config tracer also
// supports the corresponding explicit CommonJS and TypeScript extensions.
const TRACEABLE_BUILD_DEPENDENCY_EXTENSIONS: [&str; 6] =
    [".js", ".cjs", ".mjs", ".ts", ".cts", ".mts"];

#[derive(Debug, Clone, Deserialize)]
#[turbo_tasks::value]
#[serde(rename_all = "camelCase")]
struct WebpackLoadersProcessingResult {
    #[serde(with = "either::serde_untagged")]
    #[bincode(with = "turbo_bincode::either")]
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    source: Either<RcStr, BytesBase64>,
    map: Option<RcStr>,
    assets: Option<Vec<LoaderEmittedAsset>>,
}

use turbo_tasks_hash::{encode_hex, hash_xxh3_hash64};
use turbopack_core::loader::{WebpackLoaderItem, WebpackLoaderItems};

/// Serialize a loader chain once for all modules that use the same configuration.
///
/// The task key is the shared `WebpackLoaderItems` value, so distinct loader chains
/// remain distinct and changes to the chain produce a new serialization.
#[turbo_tasks::function]
async fn webpack_loader_options(loaders: Vc<WebpackLoaderItems>) -> Result<Vc<JsonValue>> {
    Ok(Vc::cell(json!(*loaders.await?)))
}

#[turbo_tasks::value]
pub struct WebpackLoaders {
    evaluate_context: ResolvedVc<Box<dyn AssetContext>>,
    execution_context: ResolvedVc<ExecutionContext>,
    loaders: ResolvedVc<WebpackLoaderItems>,
    target: ResolvedVc<RcStr>,
    mode: RcStr,
    rename_as: Option<RcStr>,
    /// When true, the ident of the processed source gets a modifier with a hash of the loaders and
    /// their options, so it doesn't collide with the original source or with the same source
    /// processed by other loaders.
    unique_ident: bool,
    resolve_options_context: ResolvedVc<ResolveOptionsContext>,
    source_maps: bool,
    config_tracing_context: ResolvedVc<Box<dyn AssetContext>>,
    emitted_files_location: Option<ResolvedVc<EmittedFilesLocation>>,
}

#[turbo_tasks::value_impl]
impl WebpackLoaders {
    /// `unique_ident` should be true when the same source can also be processed without these
    /// loaders or with other loader options (e.g. loaders requested per import): the processed
    /// source's ident then gets a modifier with a hash of the loaders and their options.
    #[turbo_tasks::function]
    pub fn new(
        evaluate_context: ResolvedVc<Box<dyn AssetContext>>,
        execution_context: ResolvedVc<ExecutionContext>,
        loaders: ResolvedVc<WebpackLoaderItems>,
        target: ResolvedVc<RcStr>,
        mode: RcStr,
        rename_as: Option<RcStr>,
        unique_ident: bool,
        resolve_options_context: ResolvedVc<ResolveOptionsContext>,
        source_maps: bool,
        config_tracing_context: ResolvedVc<Box<dyn AssetContext>>,
        emitted_files_location: Option<ResolvedVc<EmittedFilesLocation>>,
    ) -> Vc<Self> {
        WebpackLoaders {
            evaluate_context,
            execution_context,
            loaders,
            target,
            mode,
            rename_as,
            unique_ident,
            resolve_options_context,
            source_maps,
            config_tracing_context,
            emitted_files_location,
        }
        .cell()
    }
}

#[turbo_tasks::value_impl]
impl SourceTransform for WebpackLoaders {
    #[turbo_tasks::function]
    fn transform(
        self: ResolvedVc<Self>,
        source: ResolvedVc<Box<dyn Source>>,
        asset_context: ResolvedVc<Box<dyn AssetContext>>,
    ) -> Vc<Box<dyn Source>> {
        Vc::upcast(
            WebpackLoadersProcessedAsset {
                transform: self,
                source,
                asset_context,
            }
            .cell(),
        )
    }
}

/// An ident modifier with a hash of the loaders, including their options.
fn loaders_ident_modifier(loaders: &[WebpackLoaderItem]) -> Result<RcStr> {
    let json = serde_json::to_string(loaders)?;
    Ok(format!("loaders {}", encode_hex(hash_xxh3_hash64(json.as_bytes()))).into())
}

#[turbo_tasks::value]
struct WebpackLoadersProcessedAsset {
    transform: ResolvedVc<WebpackLoaders>,
    source: ResolvedVc<Box<dyn Source>>,
    asset_context: ResolvedVc<Box<dyn AssetContext>>,
}

#[turbo_tasks::value_impl]
impl Source for WebpackLoadersProcessedAsset {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        let ident_vc = self.source.ident();
        let transform = self.transform.await?;
        let rename_as = transform.rename_as.as_ref();
        if !transform.unique_ident && rename_as.is_none() {
            return Ok(ident_vc);
        }
        let ident = ident_vc.await?;
        let rename_as =
            rename_as.filter(|rename_as| !is_redundant_rename(rename_as, &ident.path.path));
        if !transform.unique_ident && rename_as.is_none() {
            return Ok(ident_vc);
        }
        let mut ident = ReadRef::into_owned(ident);
        if let Some(rename_as) = rename_as {
            ident = ident.rename_as(rename_as);
        }
        if transform.unique_ident {
            ident = ident.with_modifier(loaders_ident_modifier(&transform.loaders.await?)?);
        }
        Ok(ident.into_vc())
    }

    #[turbo_tasks::function]
    async fn description(&self) -> Result<Vc<RcStr>> {
        let inner = self.source.description().await?;
        let loaders = self.transform.await?.loaders.await?;
        let loader_names: Vec<&str> = loaders.iter().map(|l| l.loader.as_str()).collect();
        Ok(Vc::cell(
            format!(
                "loaders [{}] transform of {}",
                loader_names.join(", "),
                inner
            )
            .into(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl Asset for WebpackLoadersProcessedAsset {
    #[turbo_tasks::function]
    async fn content(self: Vc<Self>) -> Result<Vc<AssetContent>> {
        Ok(*self.process().await?.content)
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for WebpackLoadersProcessedAsset {
    /// Files emitted by the loaders, including those of an inner loader chain and any
    /// `importModule` subgraphs.
    #[turbo_tasks::function]
    async fn references(self: Vc<Self>) -> Result<Vc<OutputAssetsWithReferenced>> {
        let this = self.await?;
        let processed = self.process().await?;
        let own = emitted_files_output_assets(
            this.source,
            &processed.emitted_files,
            this.transform.await?.emitted_files_location,
        )
        .await?;
        if processed.imported_emitted_assets.is_empty() {
            return Ok(own);
        }
        let own = own.await?;
        let mut assets = own.assets.owned().await?;
        assets.extend(processed.imported_emitted_assets.iter().copied());
        Ok(OutputAssetsWithReferenced {
            assets: ResolvedVc::cell(assets),
            referenced_assets: own.referenced_assets,
            references: own.references,
        }
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl GenerateSourceMap for WebpackLoadersProcessedAsset {
    #[turbo_tasks::function]
    async fn generate_source_map(self: Vc<Self>, _ty: SourceMapType) -> Result<Vc<FileContent>> {
        Ok(*self.process().await?.source_map)
    }
}

#[turbo_tasks::value]
struct ProcessWebpackLoadersResult {
    content: ResolvedVc<AssetContent>,
    source_map: ResolvedVc<FileContent>,
    emitted_files: Vec<ResolvedVc<EmittedFile>>,
    imported_emitted_assets: Vec<ResolvedVc<Box<dyn OutputAsset>>>,
}

#[turbo_tasks::function]
async fn webpack_loaders_executor(
    evaluate_context: Vc<Box<dyn AssetContext>>,
) -> Result<Vc<ProcessResult>> {
    Ok(evaluate_context.process(
        Vc::upcast(FileSource::new(
            embed_file_path(rcstr!("transforms/webpack-loaders.ts"))
                .owned()
                .await?,
        )),
        ReferenceType::Internal(InnerAssets::empty().to_resolved().await?),
    ))
}

fn is_absolute_path(path: &str) -> bool {
    let path = Path::new(path);
    path.has_root() || matches!(path.components().next(), Some(Component::Prefix(_)))
}

async fn try_loader_path(cwd: &FileSystemPath, path: &str) -> Result<Option<FileSystemPath>> {
    // Join relative paths lexically. Reading the filesystem would make the calling task depend on
    // the project's location, which breaks reusing the persistent cache after moving the project.
    if !is_absolute_path(path)
        && let Some(path) = cwd.try_join(&sys_to_unix(path))
    {
        return Ok(Some(path));
    }
    let fs = ResolvedVc::try_downcast_type::<DiskFileSystem>(cwd.fs)
        .context("webpack loader working directory must be on a disk filesystem")?;
    fs.await?
        .try_from_sys_path_across_roots(fs, Path::new(path), cwd)
        .await
}

async fn loader_path(cwd: &FileSystemPath, path: &str) -> Result<FileSystemPath> {
    try_loader_path(cwd, path)
        .await?
        .with_context(|| format!("webpack loader path {path:?} is outside configured roots"))
}

/// Resolves a path passed to the loader's `fs`. As elsewhere in Turbopack, `..` is applied
/// lexically before symlinks are followed. Returns `None` when Node's callback will report the
/// error instead.
async fn resolve_loader_path(cwd: &FileSystemPath, path: &str) -> Result<Option<FileSystemPath>> {
    match loader_path(cwd, path).await?.realpath().await? {
        Ok(path) => Ok(Some(path)),
        // Changes behind a symlink leaving the configured roots can't be tracked.
        Err(error) if matches!(error.kind(), RealPathErrorType::Invalid { .. }) => {
            Err(error.into())
        }
        Err(_) => Ok(None),
    }
}

/// Subscribes to the content of a file that the loader reported as read, and returns until when a
/// change of the file might have gone unnoticed
/// ([`CompletionWithTimestamps::unknown_before_timestamp`]).
async fn track_loader_file(cwd: &FileSystemPath, file: &str) -> Result<Option<u64>> {
    // Prefer the real path, so that changes behind symlinks are tracked. The real path can't be
    // resolved for a missing file (e.g. deleted after the loader read it) or a broken symlink, so
    // track the path as reported then.
    let path = match resolve_loader_path(cwd, file).await {
        Ok(Some(path)) => path,
        Ok(None) | Err(_) => loader_path(cwd, file).await?,
    };
    Ok(path
        .track_file_with_timestamps()
        .await?
        .unknown_before_timestamp)
}

async fn register_loader_stat_dependencies(cwd: &FileSystemPath, file: &str) -> Result<()> {
    let Some(path) = resolve_loader_path(cwd, file).await? else {
        return Ok(());
    };
    let fs = ResolvedVc::try_downcast_type::<DiskFileSystem>(path.fs)
        .expect("resolved loader paths are backed by DiskFileSystem");
    fs.full_metadata(path).await?;
    Ok(())
}

/// Like Node's `readdir` with `recursive: true`, this descends into subdirectories, including
/// symlinked ones. Each real directory is read once, so symlink cycles terminate.
async fn track_loader_directory_read(path: FileSystemPath, recursive: bool) -> Result<()> {
    if !recursive {
        // DETERMINISM: The read only registers a dependency; no entries are enumerated.
        path.read_dir().await?;
        return Ok(());
    }
    let mut visited = FxHashSet::default();
    let mut pending = vec![path];
    while let Some(path) = pending.pop() {
        if !visited.insert(path.clone()) {
            continue;
        }
        // DETERMINISM: Entry order only changes the traversal order. Every subdirectory is
        // visited and nothing order-dependent is returned.
        let DirectoryContent::Entries(entries) = &*path.read_dir().await? else {
            continue;
        };
        for entry in entries.values() {
            if let DirectoryEntry::Directory(path) = entry.clone().resolve_symlink().await? {
                pending.push(path);
            }
        }
    }
    Ok(())
}

async fn build_dependency_path(
    cwd: &FileSystemPath,
    path: &RcStr,
) -> Result<Option<FileSystemPath>> {
    let path = try_loader_path(cwd, path).await?;
    if path.is_none() {
        Completion::session_dependent().await?;
    }
    Ok(path)
}

async fn build_dependency_paths(
    cwd: &FileSystemPath,
    paths: &[RcStr],
) -> Result<Vec<FileSystemPath>> {
    Ok(paths
        .iter()
        .map(|path| build_dependency_path(cwd, path))
        .try_join()
        .await?
        .into_iter()
        .flatten()
        .collect())
}

/// Resolves `path`'s realpath while tracking every followed symlink. Marks the task
/// session-dependent if a symlink leaves the configured roots so its target can't be watched.
async fn resolve_tracked_realpath(path: &FileSystemPath) -> Result<Option<FileSystemPath>> {
    let realpath = path.realpath_with_links().await?;
    for symlink in realpath.symlinks.iter() {
        symlink.read_link().await?;
    }
    match &realpath.path_result {
        Ok(path) => Ok(Some(path.clone())),
        Err(error) => {
            if matches!(error.kind(), RealPathErrorType::Invalid { .. }) {
                Completion::session_dependent().await?;
            }
            Ok(None)
        }
    }
}

/// Tracks a build file with [`FileSystemPath::track_file_with_timestamps`], following symlinks.
/// Returns the latest point in time at which a change of the file might have gone unnoticed.
#[turbo_tasks::function]
async fn build_file_changed(path: FileSystemPath) -> Result<Vc<CompletionWithTimestamps>> {
    let mut unknown_before_timestamp = None;
    if let Some(path) = resolve_tracked_realpath(&path).await?
        && matches!(
            &*path.get_type().await?,
            FileSystemEntryType::File | FileSystemEntryType::NotFound
        )
    {
        unknown_before_timestamp = path
            .track_file_with_timestamps()
            .await?
            .unknown_before_timestamp;
    }
    Ok(CompletionWithTimestamps {
        unknown_before_timestamp,
    }
    .cell())
}

// TODO: This creates a task that's keyed on the list of file paths, which might churn through tasks
// (creating more pressure for task GC).
/// Tracks the build files reported by a loader with
/// [`FileSystemPath::track_file_with_timestamps`], and reports an issue for build dependencies
/// that aren't files. Returns the latest point in time at which a change of a tracked file might
/// have gone unnoticed.
#[turbo_tasks::function]
async fn build_files_changed(
    paths: Vec<FileSystemPath>,
    source: ResolvedVc<Box<dyn Source>>,
) -> Result<Vc<CompletionWithTimestamps>> {
    let mut unknown_before_timestamp = None;
    for path in paths {
        let supported = match resolve_tracked_realpath(&path).await? {
            Some(path) => {
                let entry_type = path.get_type().await?;
                match &*entry_type {
                    FileSystemEntryType::File | FileSystemEntryType::NotFound => {
                        let tracked = path.track_file_with_timestamps().await?;
                        unknown_before_timestamp =
                            unknown_before_timestamp.max(tracked.unknown_before_timestamp);
                        matches!(&*entry_type, FileSystemEntryType::File)
                    }
                    FileSystemEntryType::Directory
                    | FileSystemEntryType::Symlink
                    | FileSystemEntryType::Other
                    | FileSystemEntryType::Error => false,
                }
            }
            None => false,
        };
        if !supported {
            BuildDependencyIssue {
                source: IssueSource::from_source_only(source),
                path,
            }
            .resolved_cell()
            .emit();
        }
    }
    Ok(CompletionWithTimestamps {
        unknown_before_timestamp,
    }
    .cell())
}

/// Returns a completion that changes when any of the loader modules (or their
/// transitive dependencies) change. This makes editing a loader file invalidate
/// the cached transform of every module processed by that loader.
///
/// Loaders are resolved relative to the resource's directory, matching webpack
/// semantics (`paths: [contextDir, resourceDir]` in `webpack-loaders.ts`).
/// Loaders that fail to resolve are skipped so that the transform degrades to
/// the previous (non-invalidating) behavior instead of breaking the build.
#[turbo_tasks::function]
async fn loaders_changed(
    loaders: Vc<WebpackLoaderItems>,
    project_path: FileSystemPath,
    asset_context: Vc<Box<dyn AssetContext>>,
    resolve_options_context: Vc<ResolveOptionsContext>,
) -> Result<Vc<Completion>> {
    let options = resolve_options(project_path.clone(), resolve_options_context);
    let origin_path = project_path.clone().join("_")?;

    let completions = loaders
        .await?
        .iter()
        .map(async |loader| {
            let result = asset_context
                .resolve_asset(
                    origin_path.clone(),
                    Request::parse(Pattern::Constant(loader.loader.clone())),
                    options,
                    ReferenceType::Loader,
                )
                .await?
                .await?;
            result
                .primary_modules_raw_iter()
                .map(|m| any_source_content_changed_of_module(*m).to_resolved())
                .try_join()
                .await
        })
        .try_flat_join()
        .await?;

    Ok(Vc::<Completions>::cell(completions).completed())
}

async fn resolve_matches_expected(
    lookup_path: FileSystemPath,
    request: Vc<Request>,
    options: Vc<ResolveOptions>,
    expected_path: &FileSystemPath,
) -> Result<bool> {
    let result = resolve(lookup_path, ReferenceType::Undefined, request, options)
        .await?
        .await?;
    for source in result.primary_sources() {
        if source.ident().await?.path == *expected_path {
            return Ok(true);
        }
    }
    Ok(false)
}

async fn track_loader_resolution(
    cwd: &FileSystemPath,
    lookup_paths: &[RcStr],
    request: &RcStr,
    resolved_path: &RcStr,
) -> Result<()> {
    let Some(expected_path) = build_dependency_path(cwd, resolved_path).await? else {
        return Ok(());
    };
    let Some(expected_realpath) = resolve_tracked_realpath(&expected_path).await? else {
        return Ok(());
    };

    let (paths, parsed_request) = if is_absolute_path(request) {
        let Some(path) = build_dependency_path(cwd, request).await? else {
            return Ok(());
        };
        let parent = path.parent();
        let relative = parent
            .get_relative_request_to(&path)
            .context("loader path must be on its parent's filesystem")?;
        (
            vec![parent],
            Request::relative(
                Pattern::Constant(relative),
                RcStr::default(),
                RcStr::default(),
                false,
            ),
        )
    } else {
        let paths = build_dependency_paths(cwd, lookup_paths).await?;
        (
            paths,
            Request::parse(Pattern::Constant(RcStr::from(sys_to_unix(request)))),
        )
    };

    let options = loader_resolve_options();
    for path in paths {
        if resolve_matches_expected(path, parsed_request, options, &expected_realpath).await? {
            return Ok(());
        }
    }
    // Node resolved the loader outside the modeled lookup paths (e.g. via `NODE_PATH`).
    Completion::session_dependent().await?;
    Ok(())
}

/// Tracks a cached CommonJS child lookup following webpack's
/// `FileSystemInfo.resolveBuildDependencies` without hooking Node's module resolver. Replays the
/// reconstructed request through Turbopack's resolver and falls back to `session_dependent()` if it
/// does not resolve to `expected_path`.
async fn track_build_module_request(
    lookup_path: FileSystemPath,
    request: &str,
    expected_path: &FileSystemPath,
) -> Result<()> {
    if is_absolute_path(request) {
        Completion::session_dependent().await?;
        return Ok(());
    }
    let Some(expected_realpath) = resolve_tracked_realpath(expected_path).await? else {
        return Ok(());
    };

    let options = node_cjs_child_resolve_options();

    // Strip `.js`/`.json`/`.node` so adding an extensionless file or earlier extension invalidates
    // the cache. If a higher-priority file already existed on disk, retry with the explicit
    // filename so explicit `require('./foo.json')` keeps persistent caching.
    const EXTENSIONS: [&str; 3] = [".js", ".json", ".node"];
    let stripped = EXTENSIONS
        .iter()
        .find_map(|ext| request.strip_suffix(ext))
        .filter(|stem| !stem.is_empty() && !stem.ends_with('/'));

    let primary_request = stripped.unwrap_or(request);
    let parsed_primary = Request::parse(Pattern::Constant(RcStr::from(primary_request)));
    if let Request::Module {
        module: Pattern::Constant(module),
        ..
    } = &*parsed_primary.await?
    {
        // Turbopack's `resolve` merges all ancestor `node_modules/{module}` directories as
        // alternatives, so a nearer package with a different internal layout would fall through to
        // `expected_realpath`. Ensure the nearest existing package directory contains
        // `expected_realpath` and subscribe to absent nearer candidates.
        let mut directory = lookup_path.clone();
        loop {
            if directory.file_name() != "node_modules" {
                let candidate = directory.join(&format!("node_modules/{module}"))?;
                if let Some(package_dir) = resolve_tracked_realpath(&candidate).await?
                    && matches!(
                        &*package_dir.get_type().await?,
                        FileSystemEntryType::Directory
                    )
                {
                    if !expected_realpath.is_inside_ref(&package_dir) {
                        Completion::session_dependent().await?;
                        return Ok(());
                    }
                    break;
                }
            }
            if directory.is_root() {
                break;
            }
            directory = directory.parent();
        }
    }

    if resolve_matches_expected(
        lookup_path.clone(),
        parsed_primary,
        options,
        &expected_realpath,
    )
    .await?
    {
        return Ok(());
    }
    if stripped.is_some()
        && resolve_matches_expected(
            lookup_path,
            Request::parse(Pattern::Constant(RcStr::from(request))),
            options,
            &expected_realpath,
        )
        .await?
    {
        return Ok(());
    }
    Completion::session_dependent().await?;
    Ok(())
}

/// Tracks the build dependencies a loader evaluation reported. Paths are relative to `cwd` or
/// absolute; webpack loaders report them relative so they stay valid task inputs across machines.
/// Returns the latest point in time at which a change of a tracked file might have gone unnoticed.
#[turbo_tasks::function]
async fn build_dependencies_changed(
    cwd: FileSystemPath,
    tracing_context: Vc<Box<dyn AssetContext>>,
    file_paths: Vec<RcStr>,
    module_paths: Vec<RcStr>,
    module_requests: Vec<(RcStr, RcStr, RcStr)>,
) -> Result<Vc<CompletionWithTimestamps>> {
    let files = async {
        build_dependency_paths(&cwd, &file_paths)
            .await?
            .into_iter()
            .map(async |path| anyhow::Ok(build_file_changed(path).await?.unknown_before_timestamp))
            .try_join()
            .await
    };
    let modules = async {
        build_dependency_paths(&cwd, &module_paths)
            .await?
            .into_iter()
            .map(async |path| {
                anyhow::Ok(
                    build_module_changed(tracing_context, path)
                        .await?
                        .unknown_before_timestamp,
                )
            })
            .try_join()
            .await
    };
    let requests = async {
        module_requests
            .iter()
            .map(async |(lookup_path, request, expected_path)| {
                if let (Some(lookup_path), Some(expected_path)) = (
                    build_dependency_path(&cwd, lookup_path).await?,
                    build_dependency_path(&cwd, expected_path).await?,
                ) {
                    track_build_module_request(lookup_path, request, &expected_path).await?;
                }
                Ok::<_, anyhow::Error>(())
            })
            .try_join()
            .await?;
        Ok::<_, anyhow::Error>(())
    };
    let (files, modules, _) = try_join!(files, modules, requests)?;
    Ok(CompletionWithTimestamps {
        unknown_before_timestamp: files.into_iter().chain(modules).max().flatten(),
    }
    .cell())
}

/// Tracks a build dependency module with [`FileSystemPath::track_file_with_timestamps`] and, for
/// JS/TS modules, the content of its transitive imports. Returns the latest point in time at which
/// a change of the module file itself might have gone unnoticed.
#[turbo_tasks::function]
async fn build_module_changed(
    asset_context: Vc<Box<dyn AssetContext>>,
    path: FileSystemPath,
) -> Result<Vc<CompletionWithTimestamps>> {
    let untracked = || {
        CompletionWithTimestamps {
            unknown_before_timestamp: None,
        }
        .cell()
    };
    let Some(path) = resolve_tracked_realpath(&path).await? else {
        return Ok(untracked());
    };
    if !matches!(
        &*path.get_type().await?,
        FileSystemEntryType::File | FileSystemEntryType::NotFound
    ) {
        return Ok(untracked());
    }
    let unknown_before_timestamp = path
        .track_file_with_timestamps()
        .await?
        .unknown_before_timestamp;

    let path_string = path.to_string();
    let trace_module = TRACEABLE_BUILD_DEPENDENCY_EXTENSIONS
        .iter()
        .any(|extension| path_string.ends_with(extension));
    if trace_module
        && matches!(&*path.get_type().await?, FileSystemEntryType::File)
        && let Some(module) = *asset_context
            .process(
                Vc::upcast(FileSource::new(path)),
                ReferenceType::Internal(InnerAssets::empty().to_resolved().await?),
            )
            .try_into_module()
            .await?
    {
        any_source_content_changed_of_module(*module).await?;
    }
    Ok(CompletionWithTimestamps {
        unknown_before_timestamp,
    }
    .cell())
}

/// Resolves and tracks the build dependency requests reported by a loader with
/// [`FileSystemPath::track_file_with_timestamps`] (or
/// [`FileSystemPath::track_glob_with_timestamps`] for directories), and reports issues for
/// unsupported ones. Returns the latest point in time at which a change of a tracked file might
/// have gone unnoticed.
#[turbo_tasks::function]
async fn build_dependency_requests_changed(
    cwd: FileSystemPath,
    requests: Vec<(RcStr, bool)>,
    source: ResolvedVc<Box<dyn Source>>,
    tracing_context: Vc<Box<dyn AssetContext>>,
) -> Result<Vc<CompletionWithTimestamps>> {
    let mut unknown_before_timestamp = None;
    for (request, is_directory) in requests {
        let request_path = cwd.join(&request)?;
        if matches!(
            &*request_path.get_type().await?,
            FileSystemEntryType::Symlink
        ) {
            BuildDependencyIssue {
                source: IssueSource::from_source_only(source),
                path: request_path,
            }
            .resolved_cell()
            .emit();
            continue;
        }
        let path = if is_directory {
            match &*Request::parse(Pattern::Constant(request.clone())).await? {
                Request::Module {
                    module: Pattern::Constant(module),
                    path: Pattern::Constant(subpath),
                    ..
                } => {
                    // Webpack's directory resolver ignores exports and does not require a module
                    // entry. Track each candidate so a nearer package invalidates this lookup.
                    let mut directory = cwd.clone();
                    let path = loop {
                        let candidate =
                            directory.join(&format!("node_modules/{module}{subpath}"))?;
                        if let Some(path) = resolve_tracked_realpath(&candidate).await?
                            && matches!(&*path.get_type().await?, FileSystemEntryType::Directory)
                        {
                            break Some(path);
                        }
                        if directory.is_root() {
                            break None;
                        }
                        directory = directory.parent();
                    };
                    let Some(path) = path else {
                        UnresolvedBuildDependencyIssue {
                            source: IssueSource::from_source_only(source),
                            request,
                            error: None,
                        }
                        .resolved_cell()
                        .emit();
                        continue;
                    };
                    path
                }
                _ => request_path.clone(),
            }
        } else {
            let parsed_request = Request::parse(Pattern::Constant(request.clone()));
            let options = if request.ends_with(".mjs") {
                node_esm_resolve_options()
            } else {
                node_cjs_resolve_options()
            };
            // Both resolving and reading the result can fail; either is reported to the loader.
            let resolved = async {
                resolve(
                    cwd.clone(),
                    ReferenceType::Undefined,
                    parsed_request,
                    options,
                )
                .await?
                .await
            }
            .await;
            let (resolved_source, error) = match resolved {
                Ok(result) => (result.first_source(), None),
                Err(error) => (None, Some(format!("{error:#}").into())),
            };
            let Some(resolved_source) = resolved_source else {
                UnresolvedBuildDependencyIssue {
                    source: IssueSource::from_source_only(source),
                    request,
                    error,
                }
                .resolved_cell()
                .emit();
                continue;
            };
            resolved_source.ident().await?.path.clone()
        };
        let entry_type = path.get_type().await?;
        let (supported, tracked) = match &*entry_type {
            // `build_module_changed` tracks the file itself with timestamps as well.
            FileSystemEntryType::File if !is_directory => (
                true,
                build_module_changed(tracing_context, path.clone())
                    .await?
                    .unknown_before_timestamp,
            ),
            FileSystemEntryType::Directory if is_directory => (
                true,
                path.track_glob_with_timestamps(
                    Glob::new(rcstr!("**"), GlobOptions::default()),
                    false,
                )
                .await?
                .unknown_before_timestamp,
            ),
            FileSystemEntryType::NotFound => (
                false,
                path.track_file_with_timestamps()
                    .await?
                    .unknown_before_timestamp,
            ),
            FileSystemEntryType::File
            | FileSystemEntryType::Directory
            | FileSystemEntryType::Symlink
            | FileSystemEntryType::Other
            | FileSystemEntryType::Error => (false, None),
        };
        unknown_before_timestamp = unknown_before_timestamp.max(tracked);
        if !supported {
            BuildDependencyIssue {
                source: IssueSource::from_source_only(source),
                path,
            }
            .resolved_cell()
            .emit();
        }
    }
    Ok(CompletionWithTimestamps {
        unknown_before_timestamp,
    }
    .cell())
}

#[turbo_tasks::value_impl]
impl WebpackLoadersProcessedAsset {
    #[turbo_tasks::function]
    async fn process(&self) -> Result<Vc<ProcessWebpackLoadersResult>> {
        let transform = self.transform.await?;
        let loaders = transform.loaders.await?;

        let webpack_span = tracing::info_span!(
            "webpack loader",
            name = display(ReadRef::<WebpackLoaderItems>::as_raw_ref(&loaders))
        );

        async {
            let ExecutionContext {
                project_path,
                chunking_context,
                env,
                node_backend,
            } = &*transform.execution_context.await?;
            let evaluate_context = transform.evaluate_context;

            let webpack_loaders_executor = webpack_loaders_executor(*evaluate_context).module();

            let entries = get_evaluate_entries(
                webpack_loaders_executor,
                *evaluate_context,
                **node_backend,
                None,
            )
            .to_resolved()
            .await?;

            let module_graph = ModuleGraph::from_graphs(
                vec![SingleModuleGraph::new_with_entries(
                    entries.graph_entries().to_resolved().await?,
                    ModuleGraphOptions::default(),
                )],
                None,
            )
            .connect()
            .to_resolved()
            .await?;

            let source_ident = self.source.ident().await?;
            let resource_fs_path = &source_ident.path;
            let loader_names: Vec<RcStr> = loaders.iter().map(|l| l.loader.clone()).collect();
            let loader_options = webpack_loader_options(*transform.loaders);

            // TODO pass this into additional_invalidation again once we have proper pool handling
            //
            // Invalidate the transform when a loader module (or any of its
            // transitive dependencies) changes.
            // let loaders_changed = loaders_changed(
            //     *transform.loaders,
            //     project_path.clone(),
            //     *transform.config_tracing_context,
            //     *transform.resolve_options_context,
            // )
            // .to_resolved()
            // .await?;

            let evaluated = evaluate_webpack_loader(WebpackLoaderContext {
                entries,
                cwd: project_path.clone(),
                env: *env,
                node_backend: *node_backend,
                context_source_for_issue: self.source,
                chunking_context: *chunking_context,
                evaluate_context: transform.evaluate_context,
                build_dependency_context: transform.config_tracing_context,
                module_graph,
                resolve_options_context: Some(transform.resolve_options_context),
                asset_context: self.asset_context,
                args: vec![
                    EvaluateArg::SourceContent {
                        source: self.source,
                        // Pass non-UTF-8 content (e.g. images) to the loaders as a `Buffer`.
                        encoding: SourceContentEncoding::TextOrBinary,
                    },
                    EvaluateArg::Path(resource_fs_path.clone()),
                    // We need to pass the query string to the loader
                    EvaluateArg::Vc(ResolvedVc::cell(source_ident.query.to_string().into())),
                    EvaluateArg::Vc(loader_options.to_resolved().await?),
                    EvaluateArg::Vc(ResolvedVc::cell(transform.target.await?.to_string().into())),
                    EvaluateArg::Vc(ResolvedVc::cell(transform.mode.to_string().into())),
                    EvaluateArg::Vc(ResolvedVc::cell(transform.source_maps.into())),
                    EvaluateArg::SourceMap(self.source),
                ],
                additional_invalidation: Completion::immutable().to_resolved().await?,
                loader_names,
            })
            .await?;

            let Some(val) = &evaluated.result else {
                // An error happened, which has already been converted into an issue.
                return Ok(ProcessWebpackLoadersResult {
                    content: AssetContent::File(FileContent::NotFound.resolved_cell())
                        .resolved_cell(),
                    source_map: FileContent::NotFound.resolved_cell(),
                    emitted_files: Vec::new(),
                    imported_emitted_assets: Vec::new(),
                }
                .cell());
            };
            let processed: WebpackLoadersProcessingResult = parse_json_with_source_context(val)
                .context(
                    "Unable to deserializate response from webpack loaders transform operation",
                )?;

            // handle SourceMap
            let source_map = if !transform.source_maps {
                None
            } else {
                processed
                    .map
                    .map(|source_map| Rope::from(source_map.into_owned()))
            };
            let source_map =
                resolve_source_map_sources(source_map.as_ref(), resource_fs_path).await?;

            let file = match processed.source {
                Either::Left(str) => File::from(str),
                Either::Right(bytes) => File::from(bytes.binary),
            };
            let emitted_files = loader_emitted_assets_to_files(processed.assets, resource_fs_path)?;

            let content =
                AssetContent::File(FileContent::Content(file).resolved_cell()).resolved_cell();
            Ok(ProcessWebpackLoadersResult {
                content,
                emitted_files,
                imported_emitted_assets: evaluated.imported_emitted_assets.clone(),
                source_map: if let Some(source_map) = source_map {
                    FileContent::Content(File::from(source_map)).resolved_cell()
                } else {
                    FileContent::NotFound.resolved_cell()
                },
            }
            .cell())
        }
        .instrument(webpack_span)
        .await
    }
}

#[turbo_tasks::value]
pub(super) struct EvaluateWebpackLoaderResult {
    pub(super) result: Option<RcStr>,
    pub(super) imported_emitted_assets: Vec<ResolvedVc<Box<dyn OutputAsset>>>,
}

/// Runs the loaders. Returns `result: None` when the transformed source doesn't exist or when an
/// error was emitted as an issue.
#[turbo_tasks::function]
pub(super) async fn evaluate_webpack_loader(
    webpack_loader_context: WebpackLoaderContext,
) -> Result<Vc<EvaluateWebpackLoaderResult>> {
    let (result, imported_emitted_assets) = custom_evaluate(webpack_loader_context).await?;
    Ok(EvaluateWebpackLoaderResult {
        result,
        imported_emitted_assets,
    }
    .cell())
}

#[derive(Deserialize, Debug, PartialEq, Eq, Encode, Decode)]
#[serde(rename_all = "camelCase")]
enum LogType {
    Error,
    Warn,
    Info,
    Log,
    Debug,
    Trace,
    Group,
    GroupCollapsed,
    GroupEnd,
    Profile,
    ProfileEnd,
    Time,
    Clear,
    Status,
}

#[derive(Default)]
pub(super) struct WebpackLoaderState {
    logs: Vec<LogInfo>,
    /// When the loader execution started, in nanoseconds since the Unix epoch.
    evaluation_started: Option<u64>,
    imported_emitted_assets: Vec<ResolvedVc<Box<dyn OutputAsset>>>,
}

#[derive(Deserialize, Debug, PartialEq, Eq, Encode, Decode)]
#[serde(rename_all = "camelCase")]
pub(super) struct LogInfo {
    #[bincode(fixint)]
    time: u64,
    log_type: LogType,
    #[bincode(with = "turbo_bincode::serde_self_describing")]
    args: Vec<JsonValue>,
    trace: Option<Vec<StackFrame<'static>>>,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(super) enum InfoMessage {
    // Sent to inform Turbopack about the dependencies of the task.
    // All fields are `default` since it is ok for the client to
    // simply omit instead of sending empty arrays.
    #[serde(rename_all = "camelCase")]
    Dependencies {
        #[serde(default)]
        env_variables: Vec<RcStr>,
        #[serde(default)]
        file_paths: Vec<RcStr>,
        #[serde(default)]
        directories: Vec<(RcStr, RcStr)>,
        #[serde(default)]
        build_file_paths: Vec<RcStr>,
        #[serde(default)]
        build_dependency_requests: Vec<(RcStr, bool)>,
        #[serde(default)]
        loaded_build_file_paths: Vec<RcStr>,
        #[serde(default)]
        build_module_paths: Vec<RcStr>,
        #[serde(default)]
        loader_resolutions: Vec<(Vec<RcStr>, RcStr, RcStr)>,
        #[serde(default)]
        build_module_requests: Vec<(RcStr, RcStr, RcStr)>,
    },
    EmittedError {
        severity: IssueSeverity,
        error: StructuredError,
    },
    Log {
        logs: Vec<LogInfo>,
    },
}

#[turbo_tasks::task_input]
#[derive(Debug, Clone, Hash, PartialEq, Eq, Deserialize, Encode, Decode)]
#[serde(rename_all = "camelCase")]
pub struct WebpackResolveOptions {
    alias_fields: Option<Vec<RcStr>>,
    condition_names: Option<Vec<RcStr>>,
    no_package_json: bool,
    extensions: Option<Vec<RcStr>>,
    main_fields: Option<Vec<RcStr>>,
    no_exports_field: bool,
    main_files: Option<Vec<RcStr>>,
    no_modules: bool,
    prefer_relative: bool,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(super) enum RequestMessage {
    #[serde(rename_all = "camelCase")]
    Resolve {
        options: WebpackResolveOptions,
        lookup_path: RcStr,
        request: RcStr,
    },
    #[serde(rename_all = "camelCase")]
    TrackFileRead { file: RcStr },
    #[serde(rename_all = "camelCase")]
    TrackFileStat { file: RcStr },
    #[serde(rename_all = "camelCase")]
    TrackDirectoryRead { directory: RcStr, recursive: bool },
    #[serde(rename_all = "camelCase")]
    ImportModule { lookup_path: RcStr, request: RcStr },
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImportModuleChunk {
    path: RcStr,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<RcStr>,
    #[serde(skip_serializing_if = "Option::is_none")]
    binary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_map: Option<RcStr>,
}

#[derive(Serialize, Debug)]
#[serde(untagged)]
pub(super) enum ResponseMessage {
    Resolve {
        path: RcStr,
    },
    // Only used for tracking invalidations, no content is returned.
    TrackFileRead {},
    TrackFileStat {},
    TrackDirectoryRead {},
    #[serde(rename_all = "camelCase")]
    ImportModule {
        entry_path: RcStr,
        chunks: Vec<ImportModuleChunk>,
    },
}

#[turbo_tasks::task_input]
#[derive(Clone, PartialEq, Eq, Hash, Debug, Encode, Decode)]
pub(super) struct WebpackLoaderContext {
    pub(super) entries: ResolvedVc<EvaluateEntries>,
    pub(super) cwd: FileSystemPath,
    pub(super) env: ResolvedVc<Box<dyn ProcessEnv>>,
    pub(super) node_backend: ResolvedVc<Box<dyn NodeBackend>>,
    pub(super) context_source_for_issue: ResolvedVc<Box<dyn Source>>,
    pub(super) module_graph: ResolvedVc<ModuleGraph>,
    pub(super) chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    pub(super) evaluate_context: ResolvedVc<Box<dyn AssetContext>>,
    pub(super) build_dependency_context: ResolvedVc<Box<dyn AssetContext>>,
    pub(super) resolve_options_context: Option<ResolvedVc<ResolveOptionsContext>>,
    pub(super) asset_context: ResolvedVc<Box<dyn AssetContext>>,
    pub(super) args: Vec<EvaluateArg>,
    pub(super) additional_invalidation: ResolvedVc<Completion>,
    /// Names of the loaders being applied to the source, in pipeline order.
    /// Used to enrich error messages and issue details so users know which
    /// loader chain was running when an error occurred.
    pub(super) loader_names: Vec<RcStr>,
}

#[cfg(test)]
mod tests {
    use anyhow::Result;
    use serde_json::Value as JsonValue;
    use turbo_tasks::{OrderedJsonMap, ResolvedVc, Vc};
    use turbo_tasks_testing::{Registration, register, run_once_without_cache_check};
    use turbopack_core::loader::{WebpackLoaderItem, WebpackLoaderItems};

    use super::webpack_loader_options;

    static REGISTRATION: Registration = register!();

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn webpack_loader_options_are_shared_by_configuration() {
        run_once_without_cache_check(&REGISTRATION, async {
            #[turbo_tasks::function(operation, root)]
            async fn read_loader_options(
                loaders: ResolvedVc<WebpackLoaderItems>,
            ) -> Result<Vc<JsonValue>> {
                Ok(webpack_loader_options(*loaders))
            }

            let first_options: OrderedJsonMap =
                serde_json::from_str(r#"{"first":1,"second":2}"#).unwrap();
            let first_loaders = WebpackLoaderItems(vec![
                WebpackLoaderItem {
                    loader: "loader-a".into(),
                    options: first_options,
                },
                WebpackLoaderItem {
                    loader: "loader-b".into(),
                    options: OrderedJsonMap::new(),
                },
            ])
            .cell();
            let first = webpack_loader_options(first_loaders);
            let same_configuration = webpack_loader_options(first_loaders);

            assert_eq!(
                Vc::into_raw(first),
                Vc::into_raw(same_configuration),
                "the same loader configuration should reuse its serialized task output"
            );
            assert_eq!(
                &*read_loader_options(first_loaders.to_resolved().await?)
                    .read_strongly_consistent()
                    .await?,
                &serde_json::json!([
                    {"loader":"loader-a","options":{"first":1,"second":2}},
                    {"loader":"loader-b","options":{}}
                ])
            );

            let second_loaders = WebpackLoaderItems(vec![
                WebpackLoaderItem {
                    loader: "loader-a".into(),
                    options: serde_json::from_str(r#"{"first":3,"second":2}"#).unwrap(),
                },
                WebpackLoaderItem {
                    loader: "loader-b".into(),
                    options: OrderedJsonMap::new(),
                },
            ])
            .cell();
            let second = webpack_loader_options(second_loaders);
            assert_ne!(Vc::into_raw(first), Vc::into_raw(second));
            assert_eq!(
                &*read_loader_options(second_loaders.to_resolved().await?)
                    .read_strongly_consistent()
                    .await?,
                &serde_json::json!([
                    {"loader":"loader-a","options":{"first":3,"second":2}},
                    {"loader":"loader-b","options":{}}
                ])
            );
            Ok::<(), anyhow::Error>(())
        })
        .await
        .unwrap();
    }
}

impl WebpackLoaderContext {
    /// Format the loader chain as "loaders [a, b, c]" for inclusion in
    /// error messages and issue detail text. Returns `None` if there are
    /// no loaders, which should not normally happen but keeps the helper
    /// well-defined.
    fn loader_chain_description(&self) -> Option<RcStr> {
        if self.loader_names.is_empty() {
            None
        } else {
            Some(
                format!(
                    "loaders [{}]",
                    self.loader_names
                        .iter()
                        .map(|n| n.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                )
                .into(),
            )
        }
    }
}

impl EvaluateContext for WebpackLoaderContext {
    type InfoMessage = InfoMessage;
    type RequestMessage = RequestMessage;
    type ResponseMessage = ResponseMessage;
    type State = WebpackLoaderState;
    type Output = Vec<ResolvedVc<Box<dyn OutputAsset>>>;

    fn pool(&self) -> OperationVc<EvaluatePool> {
        get_evaluate_pool(
            self.entries,
            self.cwd.clone(),
            self.env,
            self.node_backend,
            self.chunking_context,
            self.module_graph,
            self.additional_invalidation,
            should_debug("webpack_loader"),
            // Env vars are read untracked, since we want a more granular dependency on certain env
            // vars only. So the runtime code tracks which env vars are read and send a dependency
            // message for them.
            EnvVarTracking::Untracked,
        )
    }

    fn args(&self) -> &[EvaluateArg] {
        &self.args
    }

    fn cwd(&self) -> Vc<turbo_tasks_fs::FileSystemPath> {
        self.cwd.clone().cell()
    }

    fn evaluation_started(&self, state: &mut Self::State) {
        state.evaluation_started = Some(system_time_to_nanos(SystemTime::now()));
    }

    fn keep_alive(&self) -> bool {
        true
    }

    fn crash_context_prefix(&self) -> Option<RcStr> {
        self.loader_chain_description()
    }

    async fn emit_error(&self, error: StructuredError, pool: &EvaluatePool) -> Result<()> {
        EvaluationIssue {
            error,
            source: IssueSource::from_source_only(self.context_source_for_issue),
            assets_for_source_mapping: pool.assets_for_source_mapping,
            assets_root: pool.assets_root.clone(),
            root_path: self.chunking_context.root_path().owned().await?,
            detail: self.loader_chain_description(),
        }
        .resolved_cell()
        .emit();
        Ok(())
    }

    async fn info(
        &self,
        state: &mut Self::State,
        data: Self::InfoMessage,
        pool: &EvaluatePool,
    ) -> Result<()> {
        match data {
            InfoMessage::Dependencies {
                env_variables,
                file_paths,
                directories,
                build_file_paths,
                build_dependency_requests,
                loaded_build_file_paths,
                build_module_paths,
                loader_resolutions,
                build_module_requests,
            } => {
                // We only process these dependencies to help with tracking, so if it is disabled
                // dont bother.
                if turbo_tasks::turbo_tasks().is_tracking_dependencies() {
                    // Canonicalize dependency sets so their ordering does not create new task keys.
                    let normalize = |mut paths: Vec<RcStr>| {
                        paths.sort_unstable();
                        paths.dedup();
                        paths
                    };
                    let loaded_build_file_paths = normalize(loaded_build_file_paths);
                    let build_module_paths = normalize(build_module_paths);

                    // Track dependencies of the loader task
                    //
                    // These are reported _after_ the loader actually read the dependency, so a
                    // change that races with the loader execution could be missed: the
                    // subscriptions below would only see the new content, while the loader result
                    // was computed from the old content. The subscriptions below also report
                    // until when a change might have gone unnoticed, which detects that case and
                    // invalidates the loader execution.

                    // Track all the subscriptions in parallel, since certain loaders like tailwind
                    // might add thousands of subscriptions. Each returns until when a change might
                    // have gone unnoticed.
                    let env_subscriptions = env_variables
                        .iter()
                        .map(|e| self.env.read(e.clone()))
                        .try_join();
                    let file_subscriptions = file_paths
                        .iter()
                        .map(|p| track_loader_file(&self.cwd, p))
                        .try_join();
                    let build_file_subscriptions = async {
                        if build_file_paths.is_empty() {
                            return anyhow::Ok(None);
                        }
                        let build_file_paths =
                            build_dependency_paths(&self.cwd, &build_file_paths).await?;
                        let tracked =
                            build_files_changed(build_file_paths, *self.context_source_for_issue)
                                .await?;
                        Ok(tracked.unknown_before_timestamp)
                    };
                    let loader_resolution_subscriptions = loader_resolutions
                        .iter()
                        .map(|(lookup_paths, request, resolved_path)| {
                            track_loader_resolution(&self.cwd, lookup_paths, request, resolved_path)
                        })
                        .try_join();
                    // Transforms by the same loaders report the same build dependencies, so they
                    // share one task instead of each converting every path.
                    let build_dependency_subscriptions = async {
                        if loaded_build_file_paths.is_empty()
                            && build_module_paths.is_empty()
                            && build_module_requests.is_empty()
                        {
                            return anyhow::Ok(None);
                        }
                        let tracked = build_dependencies_changed(
                            self.cwd.clone(),
                            *self.build_dependency_context,
                            loaded_build_file_paths,
                            build_module_paths,
                            build_module_requests,
                        )
                        .await?;
                        Ok(tracked.unknown_before_timestamp)
                    };
                    let build_dependency_request_subscriptions = async {
                        if build_dependency_requests.is_empty() {
                            return anyhow::Ok(None);
                        }
                        let tracked = build_dependency_requests_changed(
                            self.cwd.clone(),
                            build_dependency_requests,
                            *self.context_source_for_issue,
                            *self.build_dependency_context,
                        )
                        .await?;
                        Ok(tracked.unknown_before_timestamp)
                    };
                    let directory_subscriptions = directories
                        .iter()
                        .map(async |(dir, glob)| {
                            let tracked = loader_path(&self.cwd, dir)
                                .await?
                                .track_glob_with_timestamps(
                                    Glob::new(glob.clone(), GlobOptions::default()),
                                    false,
                                )
                                .await?;
                            anyhow::Ok(tracked.unknown_before_timestamp)
                        })
                        .try_join();
                    let (
                        _,
                        file_timestamps,
                        build_files_timestamp,
                        _,
                        build_dependencies_timestamp,
                        build_dependency_requests_timestamp,
                        directory_timestamps,
                    ) = try_join!(
                        env_subscriptions,
                        file_subscriptions,
                        build_file_subscriptions,
                        loader_resolution_subscriptions,
                        build_dependency_subscriptions,
                        build_dependency_request_subscriptions,
                        directory_subscriptions
                    )?;
                    // Taken after all tracking results were read, see `may_have_changed_since`.
                    let now = system_time_to_nanos(SystemTime::now());
                    let may_have_changed = state.evaluation_started.is_some_and(|started| {
                        [
                            build_files_timestamp,
                            build_dependencies_timestamp,
                            build_dependency_requests_timestamp,
                        ]
                        .into_iter()
                        .chain(file_timestamps)
                        .chain(directory_timestamps)
                        .any(|timestamp| may_have_changed_since(timestamp, started, now))
                    });
                    if may_have_changed {
                        // The loader might have read an outdated version of a dependency. Run it
                        // again, the dependencies are tracked now.
                        turbo_tasks::invalidate_current_task();
                    }
                }
            }
            InfoMessage::EmittedError { error, severity } => {
                EvaluateEmittedErrorIssue {
                    source: IssueSource::from_source_only(self.context_source_for_issue),
                    error,
                    severity,
                    assets_for_source_mapping: pool.assets_for_source_mapping,
                    assets_root: pool.assets_root.clone(),
                    project_dir: self.chunking_context.root_path().owned().await?,
                }
                .resolved_cell()
                .emit();
            }
            InfoMessage::Log { logs } => {
                state.logs.extend(logs);
            }
        }
        Ok(())
    }

    async fn request(
        &self,
        state: &mut Self::State,
        data: Self::RequestMessage,
        _pool: &EvaluatePool,
    ) -> Result<Self::ResponseMessage> {
        match data {
            RequestMessage::Resolve {
                options: webpack_options,
                lookup_path,
                request,
            } => {
                let Some(resolve_options_context) = self.resolve_options_context else {
                    bail!("Resolve options are not available in this context");
                };
                let lookup_path = loader_path(&self.cwd, &lookup_path).await?;
                let request = Request::parse(Pattern::Constant(request));
                let options = resolve_options(lookup_path.clone(), *resolve_options_context);

                let options = apply_webpack_resolve_options(options, webpack_options);

                let resolved = resolve(
                    lookup_path.clone(),
                    ReferenceType::Undefined,
                    request,
                    options,
                )
                .await?;

                if let Some(source) = resolved.await?.first_source() {
                    // Always return absolute paths from the resolve function.
                    let path = to_sys_path(source.ident().await?.path.clone())
                        .await?
                        .context("resolved path is not on a disk filesystem")?;
                    let path = path.to_str().context("resolved path is not valid UTF-8")?;
                    Ok(ResponseMessage::Resolve { path: path.into() })
                } else {
                    bail!(
                        "Unable to resolve {} in {}",
                        request.to_string().await?,
                        lookup_path.to_string_ref().await?
                    );
                }
            }
            RequestMessage::TrackFileRead { file } => {
                // Ignore result, we read on the JS side again to prevent some IPC overhead. Still
                // await the read though to cover at least one class of race conditions.
                if let Some(path) = resolve_loader_path(&self.cwd, &file).await? {
                    let _ = &*path.read().await?;
                }
                Ok(ResponseMessage::TrackFileRead {})
            }
            RequestMessage::TrackDirectoryRead {
                directory,
                recursive,
            } => {
                // Read before the JS side enumerates entries, so additions and removals
                // invalidate the loader even without an explicit context dependency.
                if let Some(path) = resolve_loader_path(&self.cwd, &directory).await? {
                    track_loader_directory_read(path, recursive).await?;
                }
                Ok(ResponseMessage::TrackDirectoryRead {})
            }
            RequestMessage::TrackFileStat { file } => {
                register_loader_stat_dependencies(&self.cwd, &file)
                    .await
                    .with_context(|| format!("tracking webpack loader stat of {file}"))?;
                Ok(ResponseMessage::TrackFileStat {})
            }
            RequestMessage::ImportModule {
                lookup_path,
                request,
            } => {
                let lookup_path = loader_path(&self.cwd, &lookup_path).await?;

                let request_vc = Request::parse(Pattern::Constant(request.clone()));
                let origin = PlainResolveOrigin::new(*self.asset_context, lookup_path.join("_")?);
                let resolved = esm_resolve(
                    Vc::upcast(origin),
                    request_vc,
                    EcmaScriptModulesReferenceSubType::ImportModule,
                    ResolveErrorMode::Error,
                    Some(IssueSource::from_source_only(self.context_source_for_issue)),
                )
                .await?;

                let Some(module) = resolved.await?.first_module().await? else {
                    bail!(
                        "importModule: unable to resolve {} in {}",
                        request,
                        lookup_path.to_string_ref().await?
                    );
                };

                // Cast to evaluatable asset for bundle generation
                let evaluatable = ResolvedVc::try_sidecast::<Box<dyn EvaluatableAsset>>(module)
                    .context("importModule: module is not evaluatable")?;

                // Build a module graph from the resolved module and its
                // transitive dependencies. The loader evaluates it in a separate process that can't
                // activate lazily compiled dynamic imports, so the graph includes their targets.
                let single_graph = SingleModuleGraph::new_with_entry(
                    ChunkGroupEntry::Entry {
                        modules: vec![module],
                        heuristics: EntryHeuristics::default(),
                    },
                    ModuleGraphOptions {
                        force_activated: true,
                        ..Default::default()
                    },
                );
                let import_module_graph = ModuleGraph::from_graphs(vec![single_graph], None)
                    .connect()
                    .to_resolved()
                    .await?;

                // Generate a full Node.js bundle using the real runtime
                let entry_path = self
                    .chunking_context
                    .chunk_path(
                        None,
                        module.ident(),
                        Some(rcstr!("importModule")),
                        rcstr!(".js"),
                    )
                    .owned()
                    .await?;

                let bootstrap = self.chunking_context.root_entry_chunk_group_asset(
                    entry_path.clone(),
                    ChunkGroupKey::Entry(vec![ResolvedVc::upcast(evaluatable)]),
                    *import_module_graph,
                    OutputAssets::empty(),
                    OutputAssets::empty(),
                );

                // Collect all internal assets as {path, code} pairs
                let bootstrap_resolved = bootstrap.to_resolved().await?;
                let all_assets = expand_output_assets(
                    std::iter::once(ExpandOutputAssetsInput::Asset(bootstrap_resolved)),
                    true,
                )
                .await?;
                let output_root = self.chunking_context.output_root().owned().await?;

                let mut chunks = Vec::new();
                for asset in all_assets {
                    if ResolvedVc::try_downcast_type::<EmittedOutputAsset>(asset).is_some() {
                        state.imported_emitted_assets.push(asset);
                        continue;
                    }
                    let asset_path = asset.path().owned().await?;
                    if !asset_path.is_inside_ref(&output_root) {
                        continue;
                    }
                    let Some(rel_path) = output_root.get_path_to(&asset_path) else {
                        continue;
                    };
                    // Skip source map files
                    if rel_path.ends_with(".map") {
                        continue;
                    }
                    let content = asset.content().await?;
                    let AssetContent::File(file_vc) = *content else {
                        continue;
                    };
                    let file_content = file_vc.await?;
                    let FileContent::Content(file) = &*file_content else {
                        continue;
                    };

                    if rel_path.ends_with(".js") {
                        // JavaScript chunk — send as text
                        let code: RcStr = file.content().to_str()?.into_owned().into();
                        chunks.push(ImportModuleChunk {
                            path: rel_path.into(),
                            code: Some(code),
                            binary: None,
                            source_map: None,
                        });
                    } else {
                        // Binary asset (wasm, images, etc.) — send base64-encoded
                        let bytes = file.content().to_bytes();
                        let encoded = base64::engine::general_purpose::STANDARD.encode(&*bytes);
                        chunks.push(ImportModuleChunk {
                            path: rel_path.into(),
                            code: None,
                            binary: Some(encoded),
                            source_map: None,
                        });
                    }
                }

                let entry_rel = output_root
                    .get_path_to(&entry_path)
                    .context("entry path should be inside output root")?;

                Ok(ResponseMessage::ImportModule {
                    entry_path: entry_rel.into(),
                    chunks,
                })
            }
        }
    }

    async fn finish(&self, state: Self::State, pool: &EvaluatePool) -> Result<Self::Output> {
        let has_errors = state.logs.iter().any(|log| log.log_type == LogType::Error);
        let has_warnings = state.logs.iter().any(|log| log.log_type == LogType::Warn);
        if has_errors || has_warnings {
            let logs = state
                .logs
                .into_iter()
                .filter(|log| {
                    matches!(
                        log.log_type,
                        LogType::Error
                            | LogType::Warn
                            | LogType::Info
                            | LogType::Log
                            | LogType::Clear,
                    )
                })
                .collect();

            EvaluateErrorLoggingIssue {
                source: IssueSource::from_source_only(self.context_source_for_issue),
                logging: logs,
                severity: if has_errors {
                    IssueSeverity::Error
                } else {
                    IssueSeverity::Warning
                },
                assets_for_source_mapping: pool.assets_for_source_mapping,
                assets_root: pool.assets_root.clone(),
                project_dir: self.chunking_context.root_path().owned().await?,
            }
            .resolved_cell()
            .emit();
        }
        Ok(state.imported_emitted_assets)
    }
}

/// Resolve options for tracking cached CommonJS child dependencies, matching webpack's
/// `resolveCjsAsChild` (ignores `package.json` `exports` because Node already loaded the file).
#[turbo_tasks::function]
async fn node_cjs_child_resolve_options() -> Result<Vc<ResolveOptions>> {
    let mut options = node_cjs_resolve_options().owned().await?;
    options
        .into_package
        .retain(|field| !matches!(field, ResolveIntoPackage::ExportsField { .. }));
    Ok(options.cell())
}

/// Resolve options for tracking webpack loader resolution. Node chooses the file using its active
/// conditions and runtime flags; clearing conditions to `Unknown` tracks all conditional branches
/// so changing exports invalidates the evaluation without reproducing Node's version-dependent
/// condition set.
#[turbo_tasks::function]
async fn loader_resolve_options() -> Result<Vc<ResolveOptions>> {
    let mut options = node_cjs_resolve_options().owned().await?;
    for field in &mut options.into_package {
        if let ResolveIntoPackage::ExportsField {
            conditions,
            unspecified_conditions,
        } = field
        {
            conditions.clear();
            *unspecified_conditions = ConditionValue::Unknown;
        }
    }
    for field in &mut options.in_package {
        if let ResolveInPackage::ImportsField {
            conditions,
            unspecified_conditions,
        } = field
        {
            conditions.clear();
            *unspecified_conditions = ConditionValue::Unknown;
        }
    }
    Ok(options.cell())
}

#[turbo_tasks::function]
async fn apply_webpack_resolve_options(
    resolve_options: Vc<ResolveOptions>,
    webpack_resolve_options: WebpackResolveOptions,
) -> Result<Vc<ResolveOptions>> {
    let mut resolve_options = resolve_options.owned().await?;
    if let Some(alias_fields) = webpack_resolve_options.alias_fields {
        let mut old = resolve_options
            .in_package
            .extract_if(0.., |field| {
                matches!(field, ResolveInPackage::AliasField(..))
            })
            .collect::<Vec<_>>();
        for field in alias_fields {
            if &*field == "..." {
                resolve_options.in_package.extend(take(&mut old));
            } else {
                resolve_options
                    .in_package
                    .push(ResolveInPackage::AliasField(field));
            }
        }
    }
    if let Some(condition_names) = webpack_resolve_options.condition_names {
        for conditions in get_condition_maps(&mut resolve_options) {
            let mut old = take(conditions);
            for name in &condition_names {
                if name == "..." {
                    conditions.extend(take(&mut old));
                } else {
                    conditions.insert(name.clone(), ConditionValue::Set);
                }
            }
        }
    }
    if webpack_resolve_options.no_package_json {
        resolve_options.into_package.retain(|item| {
            !matches!(
                item,
                ResolveIntoPackage::ExportsField { .. } | ResolveIntoPackage::MainField { .. }
            )
        });
    }
    if let Some(mut extensions) = webpack_resolve_options.extensions {
        if let Some(pos) = extensions.iter().position(|ext| ext == "...") {
            extensions.splice(pos..=pos, take(&mut resolve_options.extensions));
        }
        resolve_options.extensions = extensions;
    }
    if let Some(main_fields) = webpack_resolve_options.main_fields {
        let mut old = resolve_options
            .into_package
            .extract_if(0.., |field| {
                matches!(field, ResolveIntoPackage::MainField { .. })
            })
            .collect::<Vec<_>>();
        for field in main_fields {
            if &*field == "..." {
                resolve_options.into_package.extend(take(&mut old));
            } else {
                resolve_options
                    .into_package
                    .push(ResolveIntoPackage::MainField { field });
            }
        }
    }
    if webpack_resolve_options.no_exports_field {
        resolve_options
            .into_package
            .retain(|field| !matches!(field, ResolveIntoPackage::ExportsField { .. }));
    }
    if let Some(main_files) = webpack_resolve_options.main_files {
        resolve_options.default_files = main_files;
    }
    if webpack_resolve_options.no_modules {
        resolve_options.modules.clear();
    }
    if webpack_resolve_options.prefer_relative {
        resolve_options.prefer_relative = true;
    }
    Ok(resolve_options.cell())
}

/// An issue that occurred while evaluating node code.
#[turbo_tasks::value(shared)]
struct BuildDependencyIssue {
    path: FileSystemPath,
    source: IssueSource,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for BuildDependencyIssue {
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Warning
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "Unsupported webpack loader build dependency"
        )))
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Unsupported
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        self.source.file_path().await
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Line(vec![
            StyledString::Text(rcstr!("The path at ")),
            StyledString::Code(self.path.to_string().into()),
            StyledString::Text(
                " is not a supported file or explicit directory build dependency. Unsupported \
                 inputs may require restarting the development server."
                    .into(),
            ),
        ])))
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.source)
    }
}

#[turbo_tasks::value(shared)]
struct UnresolvedBuildDependencyIssue {
    request: RcStr,
    error: Option<RcStr>,
    source: IssueSource,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for UnresolvedBuildDependencyIssue {
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Warning
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "Unable to resolve webpack loader build dependency"
        )))
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Resolve
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        self.source.file_path().await
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        let mut description = vec![
            StyledString::Text(rcstr!("The build dependency request ")),
            StyledString::Code(self.request.clone()),
            StyledString::Text(rcstr!(" could not be resolved to a file.")),
        ];
        if let Some(error) = &self.error {
            description.push(StyledString::Text(
                format!(" Resolver error: {error}").into(),
            ));
        }
        Ok(Some(StyledString::Line(description)))
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.source)
    }
}

#[turbo_tasks::value(shared)]
struct EvaluateEmittedErrorIssue {
    source: IssueSource,
    severity: IssueSeverity,
    error: StructuredError,
    assets_for_source_mapping: ResolvedVc<AssetsForSourceMapping>,
    assets_root: FileSystemPath,
    project_dir: FileSystemPath,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for EvaluateEmittedErrorIssue {
    async fn file_path(&self) -> Result<FileSystemPath> {
        self.source.file_path().await
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Transform
    }

    fn severity(&self) -> IssueSeverity {
        self.severity
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!("Issue while running loader")))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(
            self.error
                .print(
                    *self.assets_for_source_mapping,
                    self.assets_root.clone(),
                    self.project_dir.clone(),
                    FormattingMode::Plain,
                )
                .await?
                .into(),
        )))
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.source)
    }
}

#[turbo_tasks::value(shared)]
struct EvaluateErrorLoggingIssue {
    source: IssueSource,
    severity: IssueSeverity,
    #[turbo_tasks(unsafe_ignore)]
    logging: Vec<LogInfo>,
    assets_for_source_mapping: ResolvedVc<AssetsForSourceMapping>,
    assets_root: FileSystemPath,
    project_dir: FileSystemPath,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for EvaluateErrorLoggingIssue {
    async fn file_path(&self) -> Result<FileSystemPath> {
        self.source.file_path().await
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Transform
    }

    fn severity(&self) -> IssueSeverity {
        self.severity
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "Error logging while running loader"
        )))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        fn fmt_args(prefix: String, args: &[JsonValue]) -> String {
            let mut iter = args.iter();
            let Some(first) = iter.next() else {
                return "".to_string();
            };
            let mut result = prefix;
            if let JsonValue::String(s) = first {
                result.push_str(s);
            } else {
                result.push_str(&first.to_string());
            }
            for arg in iter {
                result.push(' ');
                result.push_str(&arg.to_string());
            }
            result
        }
        let lines = self
            .logging
            .iter()
            .map(|log| match log.log_type {
                LogType::Error => {
                    StyledString::Strong(fmt_args("<e> ".to_string(), &log.args).into())
                }
                LogType::Warn => StyledString::Text(fmt_args("<w> ".to_string(), &log.args).into()),
                LogType::Info => StyledString::Text(fmt_args("<i> ".to_string(), &log.args).into()),
                LogType::Log => StyledString::Text(fmt_args("<l> ".to_string(), &log.args).into()),
                LogType::Clear => StyledString::Strong(rcstr!("---")),
                _ => {
                    unimplemented!("{:?} is not implemented", log.log_type)
                }
            })
            .collect::<Vec<_>>();
        Ok(Some(StyledString::Stack(lines)))
    }

    fn source(&self) -> Option<IssueSource> {
        Some(self.source)
    }
}
