use anyhow::Result;
use async_trait::async_trait;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{FxIndexMap, FxIndexSet, ResolvedVc, TryJoinIterExt, Vc};
use turbo_tasks_fs::FileSystemPath;
use turbopack_core::{
    chunk::{ChunkingContext, EntryChunkGroupResult, availability_info::AvailabilityInfo},
    context::AssetContext,
    file_source::FileSource,
    issue::{Issue, IssueExt, IssueSeverity, IssueStage, StyledString},
    module::Module,
    module_graph::{
        ModuleGraph, ModuleGraphOptions, ModuleGraphs, SingleModuleGraph,
        chunk_group_info::{ChunkGroupEntry, ChunkGroupKey, EntryHeuristics},
    },
    output::{OutputAsset, OutputAssets},
    reference_type::{EntryReferenceSubType, ReferenceType},
    source::Source,
};
use turbopack_ecmascript::references::service_worker::{
    ServiceWorkerEntryModule, service_worker_chunk_filename,
};

use crate::project::Project;

/// Discovers every `navigator.serviceWorker.register(new URL(...), { scope })` registration
/// reachable from `module_graph` — via the [`ServiceWorkerEntryModule`] markers the analyzer leaves
/// in the graph — and compiles each registered worker into a single self-contained bundle.
///
/// Each is emitted under `node_root/static/service-worker/<scope-derived name>` (e.g.
/// `static/service-worker/sw.js`) and served at the matching `/_next/static/service-worker/` URL
/// via the existing static pipeline (with a `Service-Worker-Allowed` header so it keeps its scope).
///
/// Only one service worker is supported per scope.
#[turbo_tasks::function]
pub async fn service_worker_output_assets(
    project: Vc<Project>,
    module_graph: Vc<ModuleGraph>,
) -> Result<Vc<OutputAssets>> {
    let mut assets: Vec<ResolvedVc<Box<dyn OutputAsset>>> = vec![];
    for (scope, sources) in service_worker_registrations(module_graph).await?.iter() {
        match &sources[..] {
            [] => {}
            [source] => {
                assets.push(
                    service_worker_chunk(project, scope.clone(), source.clone())
                        .to_resolved()
                        .await?,
                );
            }
            [file_path, ..] => {
                let file_path = file_path.clone();
                let mut files = sources
                    .iter()
                    .map(|path| path.path.clone())
                    .collect::<Vec<_>>();
                files.sort();
                ConflictingServiceWorkersIssue {
                    scope: scope.clone(),
                    files,
                    file_path,
                }
                .resolved_cell()
                .emit();
            }
        }
    }

    Ok(Vc::cell(assets))
}

/// The module graphs of the service workers that [`service_worker_output_assets`] compiles for
/// `module_graph`: one per scope with a single registered source. Issues in a service worker's
/// modules are traced in these graphs (e.g. `Service Worker: ./sw-helper.js <- ./sw.js`), since the
/// endpoint's own graphs don't contain them. Endpoints add them to their
/// [`Endpoint::module_graphs`][crate::route::Endpoint::module_graphs] and record them in their
/// [`EndpointOutput`][crate::route::EndpointOutput] for builds.
///
/// Scopes with conflicting sources compile no worker, so they have no graph here.
/// [`ConflictingServiceWorkersIssue`] is only emitted by [`service_worker_output_assets`].
#[turbo_tasks::function]
pub async fn service_worker_module_graphs(
    project: Vc<Project>,
    module_graph: Vc<ModuleGraph>,
) -> Result<Vc<ModuleGraphs>> {
    let graphs = service_worker_registrations(module_graph)
        .await?
        .iter()
        .filter_map(|(_, sources)| match &sources[..] {
            [source] => Some(source.clone()),
            _ => None,
        })
        .map(async |source| {
            service_worker_module_graph(project, source)
                .to_resolved()
                .await
        })
        .try_join()
        .await?;
    Ok(Vc::cell(graphs))
}

/// The service workers registered in a module graph: for each scope (in discovery order), the
/// distinct source files registered for it (in discovery order).
///
/// A `Vec` rather than an index map/set: the order is observable (output order, and which source a
/// [`ConflictingServiceWorkersIssue`] points at), and index map/set equality ignores it.
#[turbo_tasks::value(transparent)]
struct ServiceWorkerRegistrations(Vec<(RcStr, Vec<FileSystemPath>)>);

/// Discovers every `navigator.serviceWorker.register(new URL(...), { scope })` registration
/// reachable from `module_graph`, via the [`ServiceWorkerEntryModule`] markers the analyzer leaves
/// in the graph. Shared by the output and the import-trace graphs so they agree on the workers.
#[turbo_tasks::function]
async fn service_worker_registrations(
    module_graph: Vc<ModuleGraph>,
) -> Result<Vc<ServiceWorkerRegistrations>> {
    let mut by_scope: FxIndexMap<RcStr, FxIndexSet<FileSystemPath>> = FxIndexMap::default();
    for layer in module_graph.iter_graphs().await?.iter() {
        let layer = layer.connect();
        for module in layer.await?.iter_reachable_modules()? {
            if let Some(marker) = ResolvedVc::try_downcast_type::<ServiceWorkerEntryModule>(module)
            {
                let marker = marker.await?;
                let path = marker.inner.ident().await?.path.clone();
                by_scope
                    .entry(marker.scope.clone())
                    .or_default()
                    .insert(path);
            }
        }
    }
    Ok(Vc::cell(
        by_scope
            .into_iter()
            .map(|(scope, sources)| (scope, sources.into_iter().collect()))
            .collect(),
    ))
}

/// The entry module of the service worker at `source_path`.
#[turbo_tasks::function]
fn service_worker_entry_module(
    project: Vc<Project>,
    source_path: FileSystemPath,
) -> Vc<Box<dyn Module>> {
    let source: Vc<Box<dyn Source>> = Vc::upcast(FileSource::new(source_path));
    project
        .service_worker_asset_context()
        .process(
            source,
            ReferenceType::Entry(EntryReferenceSubType::default()),
        )
        .module()
}

/// The isolated module graph a service worker is compiled from. Used by [`service_worker_chunk`]
/// and, for import traces, by [`service_worker_module_graphs`].
#[turbo_tasks::function]
async fn service_worker_module_graph(
    project: Vc<Project>,
    source_path: FileSystemPath,
) -> Result<Vc<ModuleGraph>> {
    let is_production = project.next_mode().await?.is_production();
    let module = service_worker_entry_module(project, source_path)
        .to_resolved()
        .await?;
    Ok(ModuleGraph::from_graphs(
        vec![SingleModuleGraph::new_with_entry(
            ChunkGroupEntry::Entry {
                modules: vec![module],
                heuristics: EntryHeuristics::default(),
            },
            ModuleGraphOptions {
                // The module-id strategy isn't computed on this isolated service-worker graph.
                include_ident_strings: false,
                include_side_effects: is_production,
                // The service-worker chunking context doesn't enable module merging (scope
                // hoisting), so `compute_merged_modules` never runs on this graph.
                include_mergeable: false,
                include_traced: *project.should_trace().await?,
                include_binding_usage: is_production,
                force_activated: false,
            },
        )],
        /* binding_usage */ None,
    )
    .connect())
}

/// Compiles a single service worker `source_path` (registered at `scope`) into one self-contained
/// chunk emitted at `node_root/static/service-worker/<scope-derived name>`.
#[turbo_tasks::function]
async fn service_worker_chunk(
    project: Vc<Project>,
    scope: RcStr,
    source_path: FileSystemPath,
) -> Result<Vc<Box<dyn OutputAsset>>> {
    let chunking_context = project.service_worker_chunking_context();
    let node_root = project.node_root().owned().await?;
    let filename = service_worker_chunk_filename(&scope);

    let module = service_worker_entry_module(project, source_path.clone())
        .to_resolved()
        .await?;
    let own_graph = service_worker_module_graph(project, source_path);

    let EntryChunkGroupResult { asset, .. } = *chunking_context
        .entry_chunk_group(
            node_root
                .join("static")?
                .join("service-worker")?
                .join(&filename)?,
            ChunkGroupKey::Entry(vec![module]),
            own_graph,
            /* extra_chunks */ OutputAssets::empty(),
            /* extra_referenced_chunks */ OutputAssets::empty(),
            AvailabilityInfo::root(),
        )
        .await?;
    Ok(*asset)
}

/// Emitted when more than one service worker, with differing source files, is registered for the
/// same scope. Each scope can only serve a single service worker.
#[turbo_tasks::value(shared)]
struct ConflictingServiceWorkersIssue {
    scope: RcStr,
    files: Vec<RcStr>,
    file_path: FileSystemPath,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for ConflictingServiceWorkersIssue {
    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!(
            "Multiple service workers registered for the same scope."
        )))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Stack(vec![
            StyledString::Text(
                format!(
                    "Multiple service workers with different source files were registered for \
                     scope '{}'. Each scope serves a single service worker.",
                    self.scope
                )
                .into(),
            ),
            StyledString::Line(vec![
                StyledString::Text(rcstr!("Registered source files: ")),
                StyledString::Code(self.files.join(", ").into()),
            ]),
        ])))
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.file_path.clone())
    }

    fn stage(&self) -> IssueStage {
        IssueStage::ProcessModule
    }
}
