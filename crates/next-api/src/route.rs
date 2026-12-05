use std::{fmt::Display, future::Future};

use anyhow::Result;
use bincode::{Decode, Encode};
use itertools::Itertools;
use next_core::{
    app_structure::{FileSystemPathVec, NativeLanguage},
    next_app::ClientReferencesChunks,
    next_client_reference::ClientReferenceGraphResult,
};
use turbo_rcstr::RcStr;
use turbo_tasks::{
    FixintU64, FxIndexSet, JoinIterExt, NonLocalValue, OperationVc, OrderedAutoMap, ResolvedVc,
    TryJoinIterExt, Vc, debug::ValueDebugFormat,
};
use turbopack_core::{
    module::Module,
    module_graph::{GraphEntries, ModuleGraph},
    output::OutputAssets,
};

use crate::{operation::OptionEndpoint, paths::AssetPath, project::Project};

#[derive(PartialEq, Eq, ValueDebugFormat, Clone, Debug, NonLocalValue, Encode, Decode)]
pub struct AppPageRoute {
    pub original_name: RcStr,
    pub html_endpoint: ResolvedVc<Box<dyn Endpoint>>,
    pub rsc_hmr_endpoint: ResolvedVc<Box<dyn Endpoint>>,
}

#[turbo_tasks::value(shared)]
#[derive(Clone, Debug)]
pub enum Route {
    Page {
        html_endpoint: ResolvedVc<Box<dyn Endpoint>>,
        data_endpoint: Option<ResolvedVc<Box<dyn Endpoint>>>,
    },
    PageApi {
        endpoint: ResolvedVc<Box<dyn Endpoint>>,
    },
    AppPage(Vec<AppPageRoute>),
    AppNativeRoute {
        original_name: RcStr,
        language: NativeLanguage,
        endpoint: ResolvedVc<Box<dyn Endpoint>>,
    },
    AppRoute {
        original_name: RcStr,
        endpoint: ResolvedVc<Box<dyn Endpoint>>,
        has_action_manifest: bool,
    },
    Conflict,
}

#[turbo_tasks::value(transparent)]
pub struct ModuleGraphs(Vec<ResolvedVc<ModuleGraph>>);

/// Client-side modules associated with an endpoint.
#[turbo_tasks::value(shared)]
#[derive(Clone, Debug, Default)]
pub struct AnalyzeClientEntries {
    /// Server entry modules established by this endpoint's build graph.
    pub server_modules: Vec<ResolvedVc<Box<dyn Module>>>,
    /// Client entry modules used to bootstrap this endpoint, not observed requests.
    pub bootstrap_modules: Vec<ResolvedVc<Box<dyn Module>>>,
    /// Client references discovered from the endpoint's server graph.
    pub references: Vec<AnalyzeClientReference>,
}

#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub struct AnalyzeClientReference {
    /// The referenced client module, with its bundler identity and variants intact.
    pub module: ResolvedVc<Box<dyn Module>>,
    /// Producer reference category (for example ECMAScript or CSS), not a load trigger.
    pub kind: RcStr,
}

/// Direct emitted assets of a build-time chunk group. Groups may overlap: an
/// App layout group can include chunks shared with other client references.
#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub struct AnalyzeChunkGroup {
    pub kind: RcStr,
    pub trigger: Option<ResolvedVc<Box<dyn Module>>>,
    pub assets: ResolvedVc<OutputAssets>,
    /// Only Pages HTML endpoints inherit the shared _app client group.
    pub pages_html: bool,
}

#[turbo_tasks::value(transparent)]
pub struct AnalyzeChunkGroups(Vec<AnalyzeChunkGroup>);

#[turbo_tasks::value_trait]
pub trait Endpoint {
    #[turbo_tasks::function]
    fn output(self: Vc<Self>) -> Vc<EndpointOutput>;
    // fn write_to_disk(self: Vc<Self>) -> Vc<EndpointOutputPaths>;
    /// A version of the endpoint's server side output. Subscribers only check whether it
    /// changed, so an endpoint without server side output returns a constant.
    #[turbo_tasks::function]
    fn server_changed(self: Vc<Self>) -> Vc<FixintU64>;
    /// A version of the endpoint's client side output. Subscribers only check whether it
    /// changed, so an endpoint without client side output returns a constant.
    #[turbo_tasks::function]
    fn client_changed(self: Vc<Self>) -> Vc<FixintU64>;
    /// Server side changes to the output of the lazily compiled dynamic import `key`, which
    /// [`Endpoint::server_changed`] doesn't include. `key` is the import's
    /// [`activation_key`][turbopack_ecmascript::async_chunk::proxy::activation_key], the
    /// `lazy-compilation-<hash>` part of the path of its manifest chunk.
    #[turbo_tasks::function]
    fn lazy_server_changed(self: Vc<Self>, _key: RcStr) -> Vc<FixintU64> {
        Vc::cell(0)
    }
    /// Client side changes to the output of the lazily compiled dynamic import `key`, which
    /// [`Endpoint::client_changed`] doesn't include. `key` is as in
    /// [`Endpoint::lazy_server_changed`].
    #[turbo_tasks::function]
    fn lazy_client_changed(self: Vc<Self>, _key: RcStr) -> Vc<FixintU64> {
        Vc::cell(0)
    }
    /// The entry modules for the modules graph.
    #[turbo_tasks::function]
    fn entries(self: Vc<Self>) -> Vc<GraphEntries>;
    /// Build-time client bootstrap and client-reference modules for analysis.
    #[turbo_tasks::function]
    fn analyze_client_entries(self: Vc<Self>) -> Vc<AnalyzeClientEntries> {
        AnalyzeClientEntries::default().cell()
    }
    /// Build-time client chunk groups, not observed browser requests.
    #[turbo_tasks::function]
    fn analyze_chunk_groups(self: Vc<Self>) -> Vc<AnalyzeChunkGroups> {
        Vc::cell(vec![])
    }
    /// Additional entry modules for the module graph.
    /// This may read the module graph and return additional modules.
    #[turbo_tasks::function]
    fn additional_entries(self: Vc<Self>, _graph: Vc<ModuleGraph>) -> Vc<GraphEntries> {
        GraphEntries::empty()
    }
    #[turbo_tasks::function]
    fn module_graphs(self: Vc<Self>) -> Vc<ModuleGraphs>;
    /// The project this endpoint belongs to.
    #[turbo_tasks::function]
    fn project(self: Vc<Self>) -> Vc<Project>;

    /// The traced files included by this endpoint. This is only used for analysis purposes.
    /// Usually, `output()` includes the NFT file and everything else is handled outside of
    /// Turbopack.
    #[turbo_tasks::function]
    fn traced_files(self: Vc<Self>) -> Vc<FileSystemPathVec>;
}

#[derive(PartialEq, Eq, ValueDebugFormat, Clone, Debug, NonLocalValue, Encode, Decode)]
pub enum EndpointGroupKey {
    Instrumentation,
    InstrumentationEdge,
    Middleware,
    PagesError,
    PagesApp,
    PagesDocument,
    Route(RcStr),
}

impl EndpointGroupKey {
    pub fn as_str(&self) -> &str {
        match self {
            EndpointGroupKey::Instrumentation => "instrumentation",
            EndpointGroupKey::InstrumentationEdge => "instrumentation-edge",
            EndpointGroupKey::Middleware => "middleware",
            EndpointGroupKey::PagesError => "_error",
            EndpointGroupKey::PagesApp => "_app",
            EndpointGroupKey::PagesDocument => "_document",
            EndpointGroupKey::Route(route) => route,
        }
    }
}

impl Display for EndpointGroupKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EndpointGroupKey::Instrumentation => write!(f, "instrumentation"),
            EndpointGroupKey::InstrumentationEdge => write!(f, "instrumentation-edge"),
            EndpointGroupKey::Middleware => write!(f, "middleware"),
            EndpointGroupKey::PagesError => write!(f, "_error"),
            EndpointGroupKey::PagesApp => write!(f, "_app"),
            EndpointGroupKey::PagesDocument => write!(f, "_document"),
            EndpointGroupKey::Route(route) => write!(f, "{}", route),
        }
    }
}

#[derive(PartialEq, Eq, ValueDebugFormat, Clone, Debug, NonLocalValue, Encode, Decode)]
pub struct EndpointGroupEntry {
    pub endpoint: ResolvedVc<Box<dyn Endpoint>>,
    pub sub_name: Option<RcStr>,
}

#[derive(PartialEq, Eq, ValueDebugFormat, Clone, Debug, NonLocalValue, Encode, Decode)]
pub struct EndpointGroup {
    pub primary: Vec<EndpointGroupEntry>,
    pub additional: Vec<EndpointGroupEntry>,
}

impl EndpointGroup {
    pub fn from(endpoint: ResolvedVc<Box<dyn Endpoint>>) -> Self {
        Self {
            primary: vec![EndpointGroupEntry {
                endpoint,
                sub_name: None,
            }],
            additional: vec![],
        }
    }

    pub fn output_assets(&self) -> Vc<OutputAssets> {
        output_of_endpoints(
            self.primary
                .iter()
                .map(|endpoint| *endpoint.endpoint)
                .collect(),
        )
    }

    pub fn module_graphs(&self) -> Vc<ModuleGraphs> {
        module_graphs_of_endpoints(
            self.primary
                .iter()
                .map(|endpoint| *endpoint.endpoint)
                .collect(),
        )
    }

    pub fn traced_files(&self) -> Vc<FileSystemPathVec> {
        traced_files_of_endpoints(
            self.primary
                .iter()
                .map(|endpoint| *endpoint.endpoint)
                .collect(),
        )
    }
}

#[turbo_tasks::function]
async fn output_of_endpoints(endpoints: Vec<Vc<Box<dyn Endpoint>>>) -> Result<Vc<OutputAssets>> {
    let assets = endpoints
        .iter()
        .map(async |endpoint| Ok(*endpoint.output().await?.output_assets))
        .try_join()
        .await?;
    Ok(OutputAssets::concat(assets))
}

#[turbo_tasks::function]
async fn module_graphs_of_endpoints(
    endpoints: Vec<Vc<Box<dyn Endpoint>>>,
) -> Result<Vc<ModuleGraphs>> {
    // Deduplicate while preserving first-seen order, then hand back a `Vec`.
    let module_graphs = endpoints
        .iter()
        .map(async |endpoint| anyhow::Ok(endpoint.module_graphs().await?.into_iter()))
        .join()
        .await
        .into_iter()
        .flatten_ok()
        .collect::<Result<FxIndexSet<_>>>()?
        .into_iter()
        .collect::<Vec<_>>();
    Ok(Vc::cell(module_graphs))
}

#[turbo_tasks::function]
async fn traced_files_of_endpoints(
    endpoints: Vec<Vc<Box<dyn Endpoint>>>,
) -> Result<Vc<FileSystemPathVec>> {
    let mut modules: FxIndexSet<_> = FxIndexSet::default();
    for endpoint in endpoints {
        modules.extend(endpoint.traced_files().await?.iter().cloned());
    }
    Ok(Vc::cell(modules.into_iter().collect()))
}

#[turbo_tasks::value(transparent)]
pub struct EndpointGroups(Vec<(EndpointGroupKey, EndpointGroup)>);

#[turbo_tasks::value(transparent)]
pub struct Endpoints(Vec<ResolvedVc<Box<dyn Endpoint>>>);

#[turbo_tasks::function]
pub async fn endpoint_write_to_disk(
    endpoint: ResolvedVc<Box<dyn Endpoint>>,
) -> Result<Vc<EndpointOutputPaths>> {
    Ok(*endpoint_write_to_disk_output(*endpoint).await?.output_paths)
}

#[turbo_tasks::function]
async fn endpoint_write_to_disk_output(
    endpoint: ResolvedVc<Box<dyn Endpoint>>,
) -> Result<Vc<EndpointOutput>> {
    let output_op = output_assets_operation(endpoint);
    let output = output_op.connect();
    let project = output.await?.project;

    project
        .emit_all_output_assets(endpoint_output_assets_operation(output_op))
        .as_side_effect()
        .await?;

    Ok(output)
}

#[turbo_tasks::function(operation)]
fn output_assets_operation(endpoint: ResolvedVc<Box<dyn Endpoint>>) -> Vc<EndpointOutput> {
    endpoint.output()
}

#[turbo_tasks::function(operation)]
async fn endpoint_output_assets_operation(
    output: OperationVc<EndpointOutput>,
) -> Result<Vc<OutputAssets>> {
    Ok(*output.connect().await?.output_assets)
}

#[turbo_tasks::function(operation, root)]
pub async fn endpoint_write_to_disk_operation(
    endpoint: OperationVc<OptionEndpoint>,
) -> Result<Vc<WrittenEndpoint>> {
    Ok(if let Some(endpoint) = *endpoint.connect().await? {
        let output = endpoint_write_to_disk_output(*endpoint).await?;
        WrittenEndpoint {
            output_paths: (*output.output_paths.await?).clone(),
            native_build: output.native_build.clone(),
        }
        .cell()
    } else {
        WrittenEndpoint {
            output_paths: EndpointOutputPaths::NotFound,
            native_build: None,
        }
        .cell()
    })
}

#[turbo_tasks::function(operation, root)]
pub async fn endpoint_server_changed_operation(
    endpoint: OperationVc<OptionEndpoint>,
) -> Result<Vc<FixintU64>> {
    Ok(if let Some(endpoint) = *endpoint.connect().await? {
        endpoint.server_changed()
    } else {
        Vc::cell(0)
    })
}

#[turbo_tasks::function(operation, root)]
pub async fn endpoint_client_changed_operation(
    endpoint: OperationVc<OptionEndpoint>,
) -> Result<Vc<FixintU64>> {
    Ok(if let Some(endpoint) = *endpoint.connect().await? {
        endpoint.client_changed()
    } else {
        Vc::cell(0)
    })
}

#[turbo_tasks::function(operation, root)]
pub async fn endpoint_lazy_changed_operation(
    endpoint: OperationVc<OptionEndpoint>,
    server: bool,
    key: RcStr,
) -> Result<Vc<FixintU64>> {
    Ok(if let Some(endpoint) = *endpoint.connect().await? {
        if server {
            endpoint.lazy_server_changed(key)
        } else {
            endpoint.lazy_client_changed(key)
        }
    } else {
        Vc::cell(0)
    })
}

#[turbo_tasks::value(shared)]
#[derive(Debug, Clone)]
pub struct EndpointOutput {
    pub output_assets: ResolvedVc<OutputAssets>,
    pub output_paths: ResolvedVc<EndpointOutputPaths>,
    pub project: ResolvedVc<Project>,
    /// Live native input validation is independent of stable endpoint path metadata.
    pub native_build: Option<NativeBuild>,
    /// The chunks the endpoint's page loads on first load, for the route bundle stats of
    /// production builds. `None` for endpoints that don't render a page, and outside of production
    /// builds.
    pub first_load_chunks: Option<FirstLoadChunks>,
}

/// The already computed values the chunks a page loads on first load are derived from. See
/// [`crate::route_bundle_stats`].
#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub enum FirstLoadChunks {
    /// An App Router page.
    AppPage {
        client_references: ResolvedVc<ClientReferenceGraphResult>,
        client_references_chunks: ResolvedVc<ClientReferencesChunks>,
        client_shared_chunks: ResolvedVc<OutputAssets>,
    },
    /// A Pages Router page: the chunks listed in its build manifest.
    PagesPage(ResolvedVc<OutputAssets>),
}

#[turbo_tasks::value(shared)]
#[derive(Debug, Clone)]
pub enum EndpointOutputPaths {
    Native {
        /// The descriptor has a stable path; it names the content-addressed executable.
        entry_path: RcStr,
    },
    NodeJs {
        /// Relative to the root_path
        server_entry_path: RcStr,
        server_hmr_entry_paths: Vec<RcStr>,
        server_paths: Vec<AssetPath>,
        client_paths: Vec<RcStr>,
    },
    Edge {
        server_paths: Vec<AssetPath>,
        client_paths: Vec<RcStr>,
    },
    NotFound,
}

/// A publication result, including live validation state that must not invalidate path metadata.
#[turbo_tasks::value(shared)]
#[derive(Debug, Clone)]
pub struct WrittenEndpoint {
    pub output_paths: EndpointOutputPaths,
    pub native_build: Option<NativeBuild>,
}

impl WrittenEndpoint {
    pub fn native_build_succeeded(&self) -> bool {
        self.native_build
            .as_ref()
            .is_some_and(NativeBuild::succeeded)
    }
}

/// The compiler run behind a native route, which its compiler's input validation watches. Each
/// language has its own compiler crate and result type.
#[turbo_tasks::value(shared)]
#[derive(Debug, Clone)]
pub enum NativeBuild {
    Go(turbopack_go::GoBundleResult),
    Rust(turbopack_rust::CargoBundleResult),
}

impl NativeBuild {
    pub fn succeeded(&self) -> bool {
        match self {
            NativeBuild::Go(build) => {
                matches!(build.outcome, turbopack_go::GoBuildOutcome::Success(_))
            }
            NativeBuild::Rust(build) => {
                matches!(build.outcome, turbopack_rust::CargoBuildOutcome::Success(_))
            }
        }
    }

    fn go(&self) -> Option<&turbopack_go::GoBundleResult> {
        match self {
            NativeBuild::Go(build) => Some(build),
            NativeBuild::Rust(_) => None,
        }
    }

    fn rust(&self) -> Option<&turbopack_rust::CargoBundleResult> {
        match self {
            NativeBuild::Rust(build) => Some(build),
            NativeBuild::Go(_) => None,
        }
    }
}

/// The routes as map from pathname to route. (pathname includes the leading
/// slash)
#[turbo_tasks::value(transparent)]
pub struct Routes(OrderedAutoMap<RcStr, Route>);

/// Accept endpoint output using the native compiler's live-input validation contract.
/// JavaScript and edge output require no additional validation.
///
/// Each compiler validates the builds it produced and accepts the others' results, so the two
/// validations nest: a build that went stale invalidates itself and the outer read starts over.
pub async fn read_with_validated_endpoint<T, F: Future<Output = Result<T>>>(
    read: impl FnMut() -> F,
    get_output: impl Fn(&T) -> Option<&WrittenEndpoint>,
) -> Result<T> {
    let read = std::sync::Arc::new(std::sync::Mutex::new(read));
    let get_output = &get_output;
    turbopack_go::read_with_validated_inputs(
        || {
            let read = read.clone();
            turbopack_rust::read_with_validated_inputs(
                move || (read.lock().unwrap())(),
                move |value| {
                    get_output(value)
                        .and_then(|output| output.native_build.as_ref())
                        .and_then(NativeBuild::rust)
                },
            )
        },
        |value| {
            get_output(value)
                .and_then(|output| output.native_build.as_ref())
                .and_then(NativeBuild::go)
        },
    )
    .await
}
