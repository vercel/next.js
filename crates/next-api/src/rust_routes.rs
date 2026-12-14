//! `route.rs` Route Handlers.
//!
//! Every `route.rs` of the project is compiled into one executable, in development and in
//! production. A generated cargo crate pulls each route file in as a module (`#[path]`), and its
//! `main` hands a table of routes to the `nextjs` SDK, which serves them over the native route
//! worker protocol that Node already speaks for `route.go`. Next.js never runs application code
//! to learn what a route declares: the handler names come from parsing the source with `syn`.
//!
//! One crate and one target directory let cargo rebuild incrementally. The executable is named
//! after its content, so a rebuilt one replaces the running development worker.
//!
//! Development compiles with cargo's dev profile, which keeps edits fast. A production build
//! ships the executable, so it compiles with the release profile.

use std::{collections::HashMap, path::Path};

use anyhow::{Context, Result, bail, ensure};
use async_trait::async_trait;
use bincode::{Decode, Encode};
use next_core::{
    app_structure::{Entrypoint as AppEntrypoint, FileSystemPathVec, NativeLanguage},
    get_next_package,
    next_app::{AppPage, AppPath},
};
use rustc_hash::FxHashMap;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{FixintU64, NonLocalValue, ResolvedVc, Vc};
use turbo_tasks_fs::{File, FileContent, FileSystemPath, to_sys_path};
use turbo_tasks_hash::HashAlgorithm;
use turbopack_core::{
    asset::{AssetContent, no_hash_salt},
    issue::{Issue, IssueExt, IssueSeverity, IssueStage, StyledString},
    module_graph::GraphEntries,
    output::{OutputAsset, OutputAssets},
    virtual_output::VirtualOutputAsset,
};
use turbopack_rust::{
    CargoBuildContext, CargoBuildOutcome, CargoBuildSession, CargoBundleResult, CargoProfile,
    cargo_bundle_in_session,
};

use crate::{
    app::{create_app_paths_manifest, is_adapter_build},
    project::Project,
    route::{Endpoint, EndpointOutput, EndpointOutputPaths, ModuleGraphs, NativeBuild},
};

/// The package and binary name of the generated crate.
const CRATE_NAME: &str = "next-rust-routes";

/// Where the generated crate and its target directory live, relative to the dist directory.
const CRATE_DIRECTORY: &str = "cache/rust-routes";

/// The HTTP methods a handler can serve, in the order the generated route table lists them.
const METHODS: [&str; 7] = ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"];

// ---------------------------------------------------------------------------------------------
// Reading what a route.rs declares
// ---------------------------------------------------------------------------------------------

/// The top-level functions of a `route.rs` that name an HTTP method.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct HandlerScan {
    /// `pub fn GET`, `pub fn POST`, ... in [`METHODS`] order. `pub(crate)` counts too.
    pub methods: Vec<&'static str>,
    /// Functions named like a method that the generated program could not call (private).
    pub not_public: Vec<&'static str>,
}

/// Find the handler functions a route file declares. Only top-level items count, and nothing is
/// executed. An error is the parser's message for a file that is not valid Rust.
pub(crate) fn scan_handlers(source: &str) -> Result<HandlerScan, String> {
    let file = syn::parse_file(source).map_err(|error| error.to_string())?;
    let mut scan = HandlerScan::default();
    for item in &file.items {
        let syn::Item::Fn(function) = item else {
            continue;
        };
        let name = function.sig.ident.to_string();
        let Some(method) = METHODS.iter().find(|method| **method == name) else {
            continue;
        };
        // The generated `main` is the parent of every route module, so `pub(crate)` and
        // `pub(super)` handlers are as callable as `pub` ones.
        let callable = match &function.vis {
            syn::Visibility::Public(_) => true,
            syn::Visibility::Restricted(restricted) => !restricted.path.is_ident("self"),
            syn::Visibility::Inherited => false,
        };
        let list = if callable {
            &mut scan.methods
        } else {
            &mut scan.not_public
        };
        if !list.contains(method) {
            list.push(method);
        }
    }
    for list in [&mut scan.methods, &mut scan.not_public] {
        list.sort_by_key(|method| METHODS.iter().position(|known| known == method));
    }
    Ok(scan)
}

/// What the project's `route.rs` file says about itself.
#[turbo_tasks::value(shared)]
#[derive(Debug)]
enum RustHandlers {
    /// The route file no longer exists.
    Missing,
    /// The file could not be read as text.
    Unreadable(RcStr),
    /// The parser rejected the file. The compiler reports the real diagnostics.
    Unparsed(RcStr),
    Parsed {
        methods: Vec<RcStr>,
        not_public: Vec<RcStr>,
    },
}

/// Read one route file. Only this file is an input, so an edit elsewhere does not re-parse it.
#[turbo_tasks::function]
async fn rust_route_handlers(path: FileSystemPath) -> Result<Vc<RustHandlers>> {
    let content = path.read().await?;
    let FileContent::Content(file) = &*content else {
        return Ok(RustHandlers::Missing.cell());
    };
    let source = match file.content().to_str() {
        Ok(source) => source,
        Err(error) => return Ok(RustHandlers::Unreadable(error.to_string().into()).cell()),
    };
    Ok(match scan_handlers(&source) {
        Ok(scan) => RustHandlers::Parsed {
            methods: scan.methods.into_iter().map(RcStr::from).collect(),
            not_public: scan.not_public.into_iter().map(RcStr::from).collect(),
        },
        Err(message) => RustHandlers::Unparsed(message.into()),
    }
    .cell())
}

// ---------------------------------------------------------------------------------------------
// Generating the crate
// ---------------------------------------------------------------------------------------------

/// A Rust string literal for `value`. `str`'s `Debug` output is one: it escapes quotes,
/// backslashes and control characters, and writes anything else as is.
fn rust_string_literal(value: &str) -> String {
    format!("{value:?}")
}

/// A TOML basic string for `value`: quotes, backslashes and control characters are escaped.
fn toml_basic_string(value: &str) -> String {
    let mut literal = String::with_capacity(value.len() + 2);
    literal.push('"');
    for ch in value.chars() {
        match ch {
            '"' => literal.push_str("\\\""),
            '\\' => literal.push_str("\\\\"),
            '\u{8}' => literal.push_str("\\b"),
            '\t' => literal.push_str("\\t"),
            '\n' => literal.push_str("\\n"),
            '\u{c}' => literal.push_str("\\f"),
            '\r' => literal.push_str("\\r"),
            ch if ch.is_control() => literal.push_str(&format!("\\u{:04X}", ch as u32)),
            ch => literal.push(ch),
        }
    }
    literal.push('"');
    literal
}

/// `Cargo.toml` of the generated crate, with the SDK as a path dependency. The empty
/// `[workspace]` table keeps cargo from looking for a workspace around a crate that lives inside
/// the user's project. No `[profile]` is set, so cargo's defaults apply to the dev and the release
/// profile alike. Both unwind on panic, which the SDK needs to answer a panicking handler.
pub(crate) fn manifest_source(sdk_directory: &Path) -> Result<String> {
    let sdk = sdk_directory
        .to_str()
        .context("the path of the Next.js Rust SDK is not valid UTF-8")?;
    Ok(format!(
        "[package]\nname = {}\nversion = \"0.0.0\"\nedition = \"2021\"\npublish = \
         false\n\n[dependencies]\nnextjs = {{ path = {} }}\n\n[workspace]\n",
        toml_basic_string(CRATE_NAME),
        toml_basic_string(sdk),
    ))
}

/// One route file of the generated program.
pub(crate) struct RouteSource<'a> {
    /// Absolute path of the `route.rs` file.
    pub file: &'a Path,
    /// The route ID without `basePath`, such as `/users/[id]`.
    pub id: &'a str,
    /// The handler functions the file declares, in [`METHODS`] order.
    pub methods: &'a [&'a str],
}

/// `src/main.rs` of the generated crate: one module per route file and the table that hands them
/// to the SDK. Every string that comes from the project is written as a Rust string literal.
pub(crate) fn main_source(routes: &[RouteSource<'_>], base_path: &str) -> Result<String> {
    let mut source = String::from(
        "// Generated by Next.js. Do not edit.\n\nuse nextjs::__private::{Route, serve};\n\n",
    );
    for (index, route) in routes.iter().enumerate() {
        let file = route
            .file
            .to_str()
            .with_context(|| format!("{} is not valid UTF-8", route.file.display()))?;
        source.push_str(&format!(
            "#[allow(non_snake_case)]\n#[path = {}]\nmod route_{index};\n\n",
            rust_string_literal(file)
        ));
    }
    source.push_str("static ROUTES: &[Route] = &[\n");
    for (index, route) in routes.iter().enumerate() {
        ensure!(
            route.methods.iter().all(|method| METHODS.contains(method)),
            "unknown HTTP method in the route {}",
            route.id
        );
        let methods = route
            .methods
            .iter()
            .map(|method| format!("({}, route_{index}::{method})", rust_string_literal(method)))
            .collect::<Vec<_>>()
            .join(", ");
        source.push_str(&format!(
            "    Route {{\n        id: {},\n        pattern: {},\n        methods: \
             &[{methods}],\n    }},\n",
            rust_string_literal(route.id),
            rust_string_literal(&format!("{base_path}{}", route.id)),
        ));
    }
    source.push_str("];\n\nfn main() {\n    serve(ROUTES)\n}\n");
    Ok(source)
}

/// The OS and CPU names Node compares a native route descriptor with, from a Rust host triple.
/// They are Go's spellings (`darwin`, `amd64`), which the descriptor shares with `route.go`.
fn descriptor_target(host: &str) -> Result<(&'static str, &'static str)> {
    let arch = match host.split('-').next().unwrap_or_default() {
        "x86_64" => "amd64",
        "i386" | "i486" | "i586" | "i686" => "386",
        "aarch64" => "arm64",
        arch if arch.starts_with("armv") || arch == "arm" => "arm",
        arch if arch.starts_with("riscv64") => "riscv64",
        "powerpc64le" | "powerpc64" => "ppc64",
        "s390x" => "s390x",
        "loongarch64" => "loong64",
        _ => bail!("Unsupported CPU architecture in the Rust target {host}"),
    };
    let os = if host.contains("linux") {
        "linux"
    } else if host.contains("apple-darwin") {
        "darwin"
    } else if host.contains("windows") {
        "windows"
    } else if host.contains("freebsd") {
        "freebsd"
    } else {
        bail!("Unsupported operating system in the Rust target {host}")
    };
    Ok((os, arch))
}

// ---------------------------------------------------------------------------------------------
// The toolchain session
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
struct PoolState {
    /// The probe of each toolchain, so `cargo -V` and `rustc -vV` run once per process.
    probes: HashMap<Option<RcStr>, CargoBuildContext>,
    /// The context of every resident session handed out, to cancel on shutdown.
    contexts: HashMap<(RcStr, Option<RcStr>), CargoBuildContext>,
    closed: bool,
}

/// Owns the cargo sessions of a project container: each toolchain is probed once, and shutdown
/// cancels every running build.
#[turbo_tasks::value(evict = "never", eq = "manual")]
pub struct RustSessionPool {
    // Only process-local handles; no task references.
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip)]
    state: tokio::sync::Mutex<PoolState>,
}

impl PartialEq for RustSessionPool {
    fn eq(&self, other: &Self) -> bool {
        std::ptr::eq(self, other)
    }
}
impl Eq for RustSessionPool {}

impl RustSessionPool {
    pub fn new() -> ResolvedVc<Self> {
        Self {
            state: Default::default(),
        }
        .resolved_cell()
    }

    /// Call from a session-dependent task. Probe lazily, then retain the resident session's
    /// actual cancellation handle, including after persistent task restoration. `cargo` is a
    /// path, a name on `PATH`, or `None` for `cargo` on `PATH`.
    async fn session(
        &self,
        scope: RcStr,
        cargo: Option<RcStr>,
    ) -> Result<ResolvedVc<CargoBuildSession>> {
        let mut state = self.state.lock().await;
        ensure!(!state.closed, "the Rust compiler session has shut down");
        let probed = match state.probes.get(&cargo) {
            Some(probed) => probed.clone(),
            None => {
                let probed =
                    CargoBuildContext::host(cargo.as_ref().map(|cargo| Path::new(cargo.as_str())))
                        .await?;
                state.probes.insert(cargo.clone(), probed.clone());
                probed
            }
        };
        let session = CargoBuildSession::persistent(scope.clone(), &probed)
            .to_resolved()
            .await?;
        state
            .contexts
            .insert((scope, cargo), session.await?.context.clone());
        Ok(session)
    }

    /// Kill running builds and refuse new ones.
    pub async fn shutdown(&self) -> Result<()> {
        let mut state = self.state.lock().await;
        state.closed = true;
        for context in state.contexts.values() {
            context.cancel();
        }
        state.contexts.clear();
        Ok(())
    }
}

/// What the pool made of a request for a session: a toolchain that cannot run is a message for
/// the route files, not a failed task.
#[turbo_tasks::value(shared)]
enum RustSession {
    Ready(ResolvedVc<CargoBuildSession>),
    Unavailable(RcStr),
}

/// The session for `cargo` in the project owning `scope`. Session dependent: the probe and the
/// cancellation handle belong to this process, and a build restored from an earlier session has
/// not been validated against the toolchain or the sources.
#[turbo_tasks::function(session_dependent)]
async fn managed_session(
    scope: RcStr,
    owner: ResolvedVc<RustSessionPool>,
    cargo: Option<RcStr>,
) -> Result<Vc<RustSession>> {
    Ok(match owner.await?.session(scope, cargo).await {
        Ok(session) => RustSession::Ready(session),
        Err(error) => RustSession::Unavailable(format!("{error:#}").into()),
    }
    .cell())
}

// ---------------------------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------------------------

#[turbo_tasks::value]
struct RustRouteIssue {
    path: FileSystemPath,
    message: RcStr,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for RustRouteIssue {
    fn stage(&self) -> IssueStage {
        IssueStage::CodeGen
    }
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }
    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.path.clone())
    }
    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(
            format!("Unable to compile {}", self.path.file_name()).into(),
        ))
    }
    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(self.message.clone())))
    }
}

fn emit_route_issue(path: &FileSystemPath, message: impl Into<RcStr>) {
    RustRouteIssue {
        path: path.clone(),
        message: message.into(),
    }
    .resolved_cell()
    .emit();
}

/// The message of the issue for a route file whose flag is off.
pub(crate) const FLAG_OFF_MESSAGE: &str = "route.rs requires experimental.rustRoutes: true";

/// Emit the issue for a `route.rs` that cannot be used because `experimental.rustRoutes` is off.
pub(crate) fn emit_flag_off_issue(path: &FileSystemPath) {
    emit_route_issue(path, FLAG_OFF_MESSAGE);
}

// ---------------------------------------------------------------------------------------------
// One executable for every route
// ---------------------------------------------------------------------------------------------

/// A route file that is part of the executable.
#[derive(Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
struct RustRouteEntry {
    /// The route ID without `basePath`: the selector in `x-matched-path`, written to the
    /// descriptor.
    id: RcStr,
}

#[turbo_tasks::value(transparent, cell = "keyed")]
struct RustRouteEntries(FxHashMap<FileSystemPath, RustRouteEntry>);

/// The executable that serves every `route.rs`.
#[turbo_tasks::value(shared)]
struct RustRoutesBundle {
    /// The routes the program was generated for. A route that has no entry is not part of it.
    routes: ResolvedVc<RustRouteEntries>,
    /// File name below `server/`, when compilation succeeded.
    executable_name: Option<RcStr>,
    executable: Option<ResolvedVc<Box<dyn OutputAsset>>>,
    /// The operating system and CPU the executable was built for, as a descriptor names them.
    target: Option<(RcStr, RcStr)>,
    build: Option<CargoBundleResult>,
}

fn failed_bundle(
    routes: FxHashMap<FileSystemPath, RustRouteEntry>,
    build: Option<CargoBundleResult>,
) -> Vc<RustRoutesBundle> {
    RustRoutesBundle {
        routes: RustRouteEntries(routes).resolved_cell(),
        executable_name: None,
        executable: None,
        target: None,
        build,
    }
    .cell()
}

/// A route file the project declares.
struct RouteFile {
    page: AppPage,
    path: FileSystemPath,
}

async fn rust_route_files(project: ResolvedVc<Project>) -> Result<Vec<RouteFile>> {
    let Some(app_project) = *project.app_project().await? else {
        return Ok(vec![]);
    };
    let mut routes = vec![];
    for entrypoint in app_project.app_entrypoints().await?.values() {
        if let AppEntrypoint::AppNativeRoute {
            page,
            path,
            language: NativeLanguage::Rust,
            ..
        } = entrypoint
        {
            routes.push(RouteFile {
                page: page.clone(),
                path: path.clone(),
            });
        }
    }
    Ok(routes)
}

/// Compile every App Router `route.rs` into one executable. Each route endpoint reads this
/// task, so cargo runs once, and every route's output references the same executable. Issues
/// are attributed to the route files.
#[turbo_tasks::function]
async fn rust_routes_bundle(project: ResolvedVc<Project>) -> Result<Vc<RustRoutesBundle>> {
    let files = rust_route_files(project).await?;
    // An endpoint can outlive the app directory or the last route.rs.
    if files.is_empty() {
        return Ok(failed_bundle(FxHashMap::default(), None));
    }

    // Read what every route declares. A route that cannot be used is reported and left out, so
    // the other routes keep working.
    let mut routes = vec![];
    let mut unparsed = vec![];
    for file in &files {
        match &*rust_route_handlers(file.path.clone()).await? {
            // The route was removed since the entrypoints were read.
            RustHandlers::Missing => {}
            RustHandlers::Unreadable(message) => emit_route_issue(
                &file.path,
                format!("Unable to read {} as UTF-8 text: {message}", file.path.path),
            ),
            RustHandlers::Unparsed(message) => {
                unparsed.push((file, message.clone()));
                routes.push((file, vec![]));
            }
            RustHandlers::Parsed {
                methods,
                not_public,
            } if methods.is_empty() => {
                let mut message = String::from(
                    "route.rs declares no handler. Define a public function named after an HTTP \
                     method, for example `pub fn GET(req: &nextjs::Request) -> nextjs::Response`.",
                );
                if !not_public.is_empty() {
                    message.push_str(&format!(
                        " Found {} without `pub`.",
                        not_public
                            .iter()
                            .map(|method| format!("`fn {method}`"))
                            .collect::<Vec<_>>()
                            .join(", ")
                    ));
                }
                emit_route_issue(&file.path, message);
            }
            RustHandlers::Parsed { methods, .. } => routes.push((
                file,
                METHODS
                    .into_iter()
                    .filter(|method| methods.iter().any(|declared| declared == method))
                    .collect(),
            )),
        }
    }
    if routes.is_empty() {
        return Ok(failed_bundle(FxHashMap::default(), None));
    }
    routes.sort_by_cached_key(|(file, _)| AppPath::from(file.page.clone()).to_string());

    let entries = routes
        .iter()
        .map(|(file, _)| {
            (
                file.path.clone(),
                RustRouteEntry {
                    id: AppPath::from(file.page.clone()).to_string().into(),
                },
            )
        })
        .collect::<FxHashMap<_, _>>();
    let report = |message: RcStr| {
        for (file, _) in &routes {
            emit_route_issue(&file.path, message.clone());
        }
    };

    let project_path = project.project_path().owned().await?;
    let next_package = match get_next_package(project_path).await {
        Ok(package) => package,
        Err(error) => {
            report(format!("Unable to find the Next.js package: {error:#}").into());
            return Ok(failed_bundle(entries, None));
        }
    };
    let (Some(sdk_directory), Some(crate_directory)) = (
        to_sys_path(next_package.join("rust")?).await?,
        to_sys_path(project.node_root().owned().await?.join(CRATE_DIRECTORY)?).await?,
    ) else {
        report(rcstr!("route.rs compilation requires a disk filesystem"));
        return Ok(failed_bundle(entries, None));
    };

    let crate_directory: RcStr = crate_directory
        .to_str()
        .context("the route.rs build directory is not valid UTF-8")?
        .into();

    let owner = project
        .await?
        .rust_sessions
        .context("route.rs compilation is not enabled")?;
    let cargo = std::env::var("TURBOPACK_CARGO")
        .ok()
        .filter(|cargo| !cargo.is_empty())
        .map(RcStr::from);
    let session = match &*managed_session(crate_directory.clone(), *owner, cargo).await? {
        RustSession::Ready(session) => *session,
        RustSession::Unavailable(message) => {
            report(
                format!(
                    "Unable to run cargo: {message}\n\nroute.rs needs a Rust toolchain. Install \
                     one (https://rustup.rs), or set the TURBOPACK_CARGO environment variable to \
                     the path of the cargo executable."
                )
                .into(),
            );
            return Ok(failed_bundle(entries, None));
        }
    };

    let base_path = project.next_config().base_path().await?;
    let base_path = base_path.as_deref().unwrap_or("");
    let mut sources = vec![];
    let mut route_sources = vec![];
    for (file, methods) in &routes {
        let Some(system_path) = to_sys_path(file.path.clone()).await? else {
            report(rcstr!("route.rs compilation requires a disk filesystem"));
            return Ok(failed_bundle(entries, None));
        };
        sources.push(file.path.clone());
        route_sources.push((
            system_path,
            AppPath::from(file.page.clone()).to_string(),
            methods,
        ));
    }
    let generated = {
        let route_sources = route_sources
            .iter()
            .map(|(file, id, methods)| RouteSource {
                file,
                id,
                methods: methods.as_slice(),
            })
            .collect::<Vec<_>>();
        [
            (rcstr!("Cargo.toml"), manifest_source(&sdk_directory)?),
            (
                rcstr!("src/main.rs"),
                main_source(&route_sources, base_path)?,
            ),
        ]
        .into_iter()
        .map(|(path, text)| (path, RcStr::from(text)))
        .collect()
    };

    // `next build` produces the executable that `next start` runs, so it is optimised. `next dev`
    // recompiles after every edit, so it is not.
    let profile = if project.next_mode().await?.is_production() {
        CargoProfile::Release
    } else {
        CargoProfile::Dev
    };
    let host = session.await?.context.toolchain.host.clone();
    let result = cargo_bundle_in_session(
        project.project_root_path().owned().await?,
        sources,
        crate_directory,
        generated,
        rcstr!(CRATE_NAME),
        profile,
        *session,
    )
    .await?;

    let content = match &result.outcome {
        CargoBuildOutcome::Success(content) => *content,
        CargoBuildOutcome::Failed(message) => {
            // Cargo's rendered diagnostics already name the user's files. Attribute them to the
            // routes whose directory they mention, or to every route when they name none.
            let mut attributed = vec![];
            for (file, _) in &routes {
                let directory = to_sys_path(file.path.parent()).await?;
                if let Some(directory) = directory.as_ref().and_then(|path| path.to_str())
                    && message.contains(directory)
                {
                    attributed.push(*file);
                }
            }
            if attributed.is_empty() {
                attributed = routes.iter().map(|(file, _)| *file).collect();
            }
            for file in attributed {
                emit_route_issue(&file.path, message.clone());
            }
            return Ok(failed_bundle(entries, Some((*result).clone())));
        }
        // The endpoints decide what a stale build means in this mode.
        CargoBuildOutcome::Retry | CargoBuildOutcome::Cancelled => {
            return Ok(failed_bundle(entries, Some((*result).clone())));
        }
    };
    // The parser rejected a file that the compiler accepted: its handlers are unknown, so the
    // program serves none of them.
    if !unparsed.is_empty() {
        for (file, message) in unparsed {
            emit_route_issue(
                &file.path,
                format!("Unable to read the handlers of route.rs: {message}"),
            );
        }
        return Ok(failed_bundle(entries, Some((*result).clone())));
    }

    let (goos, goarch) = descriptor_target(&host)?;
    let hash = AssetContent::file(*content)
        .hash(no_hash_salt(), HashAlgorithm::Xxh3Hash128Hex)
        .await?;
    let executable_name: RcStr =
        format!("rust-routes-{hash}{}", std::env::consts::EXE_SUFFIX).into();
    let node_root = project.node_root().owned().await?;
    let output_root = to_sys_path(node_root.clone())
        .await?
        .context("route.rs output requires a disk filesystem")?;
    ensure!(
        !result.is_input(&output_root.join(format!("server/{executable_name}")))?,
        "native output would overwrite a route.rs input"
    );
    let executable: ResolvedVc<Box<dyn OutputAsset>> = ResolvedVc::upcast(
        VirtualOutputAsset::new(
            node_root.join(&format!("server/{executable_name}"))?,
            AssetContent::file(*content),
        )
        .to_resolved()
        .await?,
    );
    Ok(RustRoutesBundle {
        routes: RustRouteEntries(entries).resolved_cell(),
        executable_name: Some(executable_name),
        executable: Some(executable),
        target: Some((goos.into(), goarch.into())),
        build: Some((*result).clone()),
    }
    .cell())
}

// ---------------------------------------------------------------------------------------------
// The endpoint of one route.rs
// ---------------------------------------------------------------------------------------------

/// The endpoint of one `route.rs`. Its output is that route's descriptor, trace and manifest
/// entry; the executable is shared.
#[turbo_tasks::value(shared)]
pub(crate) struct RustEndpoint {
    pub project: ResolvedVc<Project>,
    pub path: FileSystemPath,
    pub page: AppPage,
}

#[turbo_tasks::value_impl]
impl RustEndpoint {
    #[turbo_tasks::function]
    fn output_paths(&self) -> Vc<EndpointOutputPaths> {
        EndpointOutputPaths::Native {
            entry_path: format!("app{}.native.json", self.page).into(),
        }
        .cell()
    }
}

#[turbo_tasks::value_impl]
impl Endpoint for RustEndpoint {
    #[turbo_tasks::function]
    async fn output(self: Vc<Self>) -> Result<Vc<EndpointOutput>> {
        let this = self.await?;
        let project = this.project;
        let native_failed = |build: Option<CargoBundleResult>| async move {
            Ok::<_, anyhow::Error>(
                EndpointOutput {
                    project,
                    output_assets: OutputAssets::empty().to_resolved().await?,
                    output_paths: self.output_paths().to_resolved().await?,
                    native_build: build.map(NativeBuild::Rust),
                    first_load_chunks: None,
                }
                .cell(),
            )
        };
        if !*project.next_config().rust_routes().await? {
            emit_flag_off_issue(&this.path);
            return native_failed(None).await;
        }
        if is_adapter_build(project).await? {
            emit_route_issue(
                &this.path,
                "route.rs is not supported with adapters yet. Remove the adapter, or use a \
                 route.ts Route Handler.",
            );
            return native_failed(None).await;
        }

        let bundle = rust_routes_bundle(*project).await?;
        // The endpoint can outlive its entry in the shared build's route list.
        let route_id = match bundle.routes.get(&this.path).await?.as_deref() {
            Some(entry) => entry.id.clone(),
            None => return native_failed(None).await,
        };
        // A stale build is revalidated and read again at the publication boundary in a watching
        // process. A build has no later read.
        if let Some(build) = &bundle.build {
            if matches!(build.outcome, CargoBuildOutcome::Retry) || !build.is_current().await? {
                ensure!(
                    *project.is_watch_enabled().await?,
                    "route.rs inputs changed during compilation; run the build again"
                );
                return native_failed(Some(build.clone())).await;
            }
            if matches!(build.outcome, CargoBuildOutcome::Cancelled) {
                bail!("Rust compilation cancelled");
            }
        }
        let (Some(executable_name), Some(executable_asset), Some((goos, goarch)), Some(build)) = (
            &bundle.executable_name,
            bundle.executable,
            &bundle.target,
            &bundle.build,
        ) else {
            return native_failed(bundle.build.clone()).await;
        };

        let original_name = this.page.to_string();
        let entry = format!("app{original_name}.native.json");
        let descriptor = serde_json::json!({
            "executable": executable_name,
            "goos": goos,
            "goarch": goarch,
            "config": {},
            "language": "rust",
            "route": route_id,
        });
        let node_root = project.node_root().owned().await?;
        let output_root = to_sys_path(node_root.clone())
            .await?
            .context("route.rs output requires a disk filesystem")?;
        for path in [
            format!("server/{entry}"),
            format!("server/{entry}.nft.json"),
            format!("server/app{original_name}/app-paths-manifest.json"),
        ] {
            ensure!(
                !build.is_input(&output_root.join(path))?,
                "native output would overwrite a route.rs input"
            );
        }
        let descriptor_path = node_root.join(&format!("server/{entry}"))?;
        let executable_path = node_root.join(&format!("server/{executable_name}"))?;
        let trace = serde_json::json!({
            "version": 1,
            "files": [descriptor_path
                .parent()
                .get_relative_path_to(&executable_path)
                .context("native executable outside descriptor filesystem")?],
        });
        let assets = vec![
            ResolvedVc::upcast(
                VirtualOutputAsset::new(
                    node_root.join(&format!("server/{entry}.nft.json"))?,
                    AssetContent::file(
                        FileContent::Content(File::from(serde_json::to_string(&trace)?)).cell(),
                    ),
                )
                .to_resolved()
                .await?,
            ),
            executable_asset,
            ResolvedVc::upcast(
                VirtualOutputAsset::new(
                    descriptor_path,
                    AssetContent::file(
                        FileContent::Content(File::from(serde_json::to_string(&descriptor)?))
                            .cell(),
                    ),
                )
                .to_resolved()
                .await?,
            ),
            create_app_paths_manifest(node_root, &original_name, entry.into()).await?,
        ];
        // Validate again before these assets are offered to the output writer.
        ensure!(
            build.is_current().await?,
            "route.rs inputs changed before publication"
        );
        Ok(EndpointOutput {
            project,
            output_assets: Vc::<OutputAssets>::cell(assets).to_resolved().await?,
            output_paths: self.output_paths().to_resolved().await?,
            native_build: Some(NativeBuild::Rust(build.clone())),
            first_load_chunks: None,
        }
        .cell())
    }

    #[turbo_tasks::function]
    async fn server_changed(self: Vc<Self>) -> Result<Vc<FixintU64>> {
        Ok(self
            .project()
            .server_changed(*self.output().await?.output_assets))
    }

    #[turbo_tasks::function]
    async fn lazy_server_changed(self: Vc<Self>, key: RcStr) -> Result<Vc<FixintU64>> {
        Ok(self
            .project()
            .lazy_server_changed(*self.output().await?.output_assets, key))
    }

    #[turbo_tasks::function]
    fn client_changed(self: Vc<Self>) -> Vc<FixintU64> {
        // There is no client side output, so it never changes.
        Vc::cell(0)
    }

    #[turbo_tasks::function]
    fn entries(self: Vc<Self>) -> Vc<GraphEntries> {
        GraphEntries::empty()
    }

    #[turbo_tasks::function]
    fn module_graphs(self: Vc<Self>) -> Vc<ModuleGraphs> {
        Vc::cell(vec![])
    }

    #[turbo_tasks::function]
    fn project(&self) -> Vc<Project> {
        *self.project
    }

    #[turbo_tasks::function]
    fn traced_files(self: Vc<Self>) -> Vc<FileSystemPathVec> {
        Vc::cell(vec![])
    }
}

#[cfg(test)]
mod tests {
    use std::{path::PathBuf, process::Command};

    use super::*;

    fn handlers(source: &str) -> Vec<&'static str> {
        scan_handlers(source).expect("valid Rust").methods
    }

    #[test]
    fn finds_public_handlers_in_method_order() {
        let source = r#"
            use nextjs::{Request, Response};
            pub fn POST(_: &Request) -> Response { Response::new(201) }
            pub fn GET(_: &Request) -> Response { Response::new(200) }
            pub fn options(_: &Request) -> Response { Response::new(204) }
            pub fn OPTIONS(_: &Request) -> Response { Response::new(204) }
        "#;
        // Method names are case sensitive, and the order does not depend on the file.
        assert_eq!(handlers(source), ["GET", "POST", "OPTIONS"]);
    }

    #[test]
    fn ignores_nested_and_non_function_items() {
        let source = r#"
            mod inner { pub fn GET() {} }
            struct S;
            impl S { pub fn DELETE(&self) {} }
            fn helper() { fn PUT() {} }
            const PATCH: u8 = 1;
            // pub fn HEAD() {}
            static S2: &str = "pub fn HEAD() {}";
        "#;
        let scan = scan_handlers(source).unwrap();
        assert!(scan.methods.is_empty(), "{scan:?}");
        assert!(scan.not_public.is_empty(), "{scan:?}");
    }

    #[test]
    fn reports_handlers_without_pub() {
        let scan =
            scan_handlers("fn GET() {}\npub(crate) fn POST() {}\npub(self) fn PUT() {}").unwrap();
        assert_eq!(scan.methods, ["POST"]);
        assert_eq!(scan.not_public, ["GET", "PUT"]);
    }

    #[test]
    fn a_syntax_error_is_reported_not_executed() {
        let message = scan_handlers("pub fn GET( {").unwrap_err();
        assert!(!message.is_empty());
    }

    #[test]
    fn maps_rust_hosts_to_descriptor_targets() {
        for (host, expected) in [
            ("x86_64-unknown-linux-gnu", ("linux", "amd64")),
            ("aarch64-unknown-linux-musl", ("linux", "arm64")),
            ("aarch64-apple-darwin", ("darwin", "arm64")),
            ("x86_64-apple-darwin", ("darwin", "amd64")),
            ("x86_64-pc-windows-msvc", ("windows", "amd64")),
            ("i686-pc-windows-msvc", ("windows", "386")),
        ] {
            assert_eq!(descriptor_target(host).unwrap(), expected, "{host}");
        }
        assert!(descriptor_target("wasm32-unknown-unknown").is_err());
        assert!(descriptor_target("x86_64-unknown-plan9").is_err());
    }

    /// Directory and route names that would break a generated file if they were pasted in
    /// unescaped: quotes, backslashes, braces, a newline, a comment start and non-ASCII text.
    const HOSTILE: &[&str] = &[
        r#"quo"te"#,
        r"back\slash",
        "new\nline",
        "{braces}",
        "/* comment */ // line",
        "caf\u{e9} \u{65e5}\u{672c}",
        "\"; compile_error!(\"injected\"); //",
    ];

    fn string_value(expr: &syn::Expr) -> String {
        match expr {
            syn::Expr::Lit(syn::ExprLit {
                lit: syn::Lit::Str(literal),
                ..
            }) => literal.value(),
            _ => panic!("not a string literal"),
        }
    }

    #[test]
    fn main_source_round_trips_hostile_strings() {
        for name in HOSTILE {
            let file = PathBuf::from(format!("/work/{name}/route.rs"));
            let id = format!("/{name}/[id]");
            let source = main_source(
                &[RouteSource {
                    file: &file,
                    id: &id,
                    methods: &["GET", "POST"],
                }],
                &format!("/{name}"),
            )
            .unwrap();
            let parsed = syn::parse_file(&source).unwrap_or_else(|error| {
                panic!("{name:?} produced invalid Rust: {error}\n{source}")
            });

            let mut module_paths = vec![];
            let mut routes = None;
            for item in &parsed.items {
                match item {
                    syn::Item::Mod(module) => {
                        for attribute in &module.attrs {
                            if attribute.path().is_ident("path") {
                                let syn::Meta::NameValue(value) = &attribute.meta else {
                                    panic!("unexpected #[path]")
                                };
                                module_paths.push(string_value(&value.value));
                            }
                        }
                    }
                    syn::Item::Static(item) => routes = Some(&*item.expr),
                    _ => {}
                }
            }
            assert_eq!(module_paths, [file.to_str().unwrap()], "{name:?}");

            let syn::Expr::Reference(reference) = routes.expect("a route table") else {
                panic!("route table is not a reference")
            };
            let syn::Expr::Array(array) = &*reference.expr else {
                panic!("route table is not an array")
            };
            let syn::Expr::Struct(route) = &array.elems[0] else {
                panic!("route is not a struct")
            };
            let field = |wanted: &str| {
                route
                    .fields
                    .iter()
                    .find(|field| matches!(&field.member, syn::Member::Named(n) if n == wanted))
                    .map(|field| &field.expr)
                    .unwrap_or_else(|| panic!("no field {wanted}"))
            };
            assert_eq!(string_value(field("id")), id, "{name:?}");
            assert_eq!(
                string_value(field("pattern")),
                format!("/{name}{id}"),
                "{name:?}"
            );
        }
    }

    #[test]
    fn main_source_rejects_unknown_methods() {
        let file = PathBuf::from("/work/route.rs");
        let result = main_source(
            &[RouteSource {
                file: &file,
                id: "/",
                methods: &["GET(); evil"],
            }],
            "",
        );
        assert!(result.is_err());
    }

    fn cargo() -> Command {
        // `cargo test` exports the cargo that runs it, so the toolchain matches.
        let mut command = Command::new(std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into()));
        command.env_remove("RUSTC_WRAPPER").env_remove("RUSTFLAGS");
        command
    }

    fn copy_directory(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            if entry.file_name() == "target" {
                continue;
            }
            let target = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_directory(&entry.path(), &target);
            } else {
                std::fs::copy(entry.path(), target).unwrap();
            }
        }
    }

    /// The generated crate for names that need escaping in both languages, compiled by a real
    /// cargo against a copy of the real SDK that also lives under such a name.
    #[test]
    fn generated_crate_builds_under_hostile_directory_names() {
        let workspace = tempfile::tempdir().unwrap();
        let hostile = "we\"ird \\ dir 'x' caf\u{e9} {a}";
        let sdk = workspace.path().join(hostile).join("sdk");
        copy_directory(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/next/rust"),
            &sdk,
        );

        let route_directory = workspace.path().join(hostile).join("app").join("[id]");
        std::fs::create_dir_all(&route_directory).unwrap();
        let route_file = route_directory.join("route.rs");
        std::fs::write(
            &route_file,
            "pub fn GET(_: &nextjs::Request) -> nextjs::Response { nextjs::Response::new(200) }\n",
        )
        .unwrap();

        let crate_directory = workspace.path().join(hostile).join("crate");
        std::fs::create_dir_all(crate_directory.join("src")).unwrap();
        std::fs::write(
            crate_directory.join("Cargo.toml"),
            manifest_source(&sdk).unwrap(),
        )
        .unwrap();
        std::fs::write(
            crate_directory.join("src/main.rs"),
            main_source(
                &[RouteSource {
                    file: &route_file,
                    id: "/[id]",
                    methods: &["GET"],
                }],
                "",
            )
            .unwrap(),
        )
        .unwrap();

        // The manifest names the SDK exactly as it is on disk.
        let metadata = cargo()
            .args([
                "metadata",
                "--offline",
                "--no-deps",
                "--format-version",
                "1",
            ])
            .current_dir(&crate_directory)
            .output()
            .unwrap();
        assert!(
            metadata.status.success(),
            "{}",
            String::from_utf8_lossy(&metadata.stderr)
        );
        let metadata: serde_json::Value = serde_json::from_slice(&metadata.stdout).unwrap();
        let package = &metadata["packages"][0];
        assert_eq!(package["name"], CRATE_NAME);
        assert_eq!(package["dependencies"][0]["name"], "nextjs");
        assert_eq!(package["dependencies"][0]["path"], sdk.to_str().unwrap());

        let build = cargo()
            .args(["build", "--offline", "--color=never"])
            .env("CARGO_TARGET_DIR", workspace.path().join("target"))
            .current_dir(&crate_directory)
            .output()
            .unwrap();
        assert!(
            build.status.success(),
            "{}",
            String::from_utf8_lossy(&build.stderr)
        );
        assert!(
            workspace
                .path()
                .join("target/debug")
                .join(format!("{CRATE_NAME}{}", std::env::consts::EXE_SUFFIX))
                .exists()
        );
    }
}
