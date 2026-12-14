//! `.go` imports in App Router's Node.js server layers (`app-rsc` and `app-route`). Importing any
//! `.go` file imports its whole package, the file's directory. Every exported function of the
//! package is importable, so an export that can't be called with JSON arguments and results is a
//! build error, not a skip. App Router can only import a package whose functions are all async.
//!
//! The package is compiled into a C shared library (`go build -buildmode=c-shared`) through a
//! generated `main` package, `templates/go_native_import_main.go`, which exports the native
//! imports ABI. The library is emitted to `server/chunks`, and the module is a generated wrapper
//! that calls it through `next/dist/esm/server/lib/native-imports.js`.
use anyhow::{Context, Result, bail, ensure};
use async_trait::async_trait;
use next_core::get_next_package;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{FxIndexMap, FxIndexSet, ReadRef, ResolvedVc, Vc, fxindexmap};
use turbo_tasks_fs::{File, FileContent, FileSystemPath, to_sys_path};
use turbo_tasks_hash::HashAlgorithm;
use turbopack::{ModuleAssetContext, module_options::CustomModuleType};
use turbopack_core::{
    asset::{Asset, AssetContent, no_hash_salt},
    chunk::{AsyncModuleInfo, ChunkItem, ChunkableModule, ChunkingContext},
    context::AssetContext,
    file_source::FileSource,
    ident::AssetIdent,
    issue::{Issue, IssueExt, IssueSeverity, IssueSource, IssueStage, StyledString},
    module::{Module, ModuleSideEffects},
    module_graph::ModuleGraph,
    output::{OutputAsset, OutputAssetsReference, OutputAssetsWithReferenced},
    reference_type::{EcmaScriptModulesReferenceSubType, ReferenceType},
    source::{OptionSource, Source},
    source_pos::SourcePos,
    virtual_source::VirtualSource,
};
use turbopack_ecmascript::{
    EcmascriptInputTransforms,
    chunk::{
        EcmascriptChunkItemContent, EcmascriptChunkPlaceable, EcmascriptExports,
        ecmascript_chunk_item,
    },
    runtime_functions::TURBOPACK_EXPORT_VALUE,
    utils::StringifyJs,
};
use turbopack_go::{
    GoBuildOutcome, GoBuildSession, GoBundleResult, GoExportedFunction, GoExports,
    GoSourcePosition, GoSourceSelection, GoSourceSet, go_exports, go_module_path,
    go_shared_library_from_sources, go_source_failure, go_source_set,
};

use crate::{
    app::{emit_go_compiler_issues, go_session, is_go_import_path_element},
    project::Project,
};

/// The module of the generated `main` package.
const MAIN_MODULE: &str = "next.local/native-import";

/// The module type of a `.go` file in a layer that can import Go. With `async_only`, a package
/// with sync functions is a build error.
#[turbo_tasks::value]
pub struct GoImportModuleType {
    project: ResolvedVc<Project>,
    async_only: bool,
}

#[turbo_tasks::value_impl]
impl GoImportModuleType {
    #[turbo_tasks::function]
    pub fn new(project: ResolvedVc<Project>, async_only: bool) -> Vc<Self> {
        GoImportModuleType {
            project,
            async_only,
        }
        .cell()
    }
}

#[turbo_tasks::value_impl]
impl CustomModuleType for GoImportModuleType {
    #[turbo_tasks::function]
    fn create_module(
        &self,
        source: Vc<Box<dyn Source>>,
        module_asset_context: Vc<ModuleAssetContext>,
        _reference_type: ReferenceType,
    ) -> Vc<Box<dyn Module>> {
        go_import_module(*self.project, source, module_asset_context, self.async_only)
    }

    #[turbo_tasks::function]
    fn extend_ecmascript_transforms(
        self: Vc<Self>,
        _preprocess: Vc<EcmascriptInputTransforms>,
        _main: Vc<EcmascriptInputTransforms>,
        _postprocess: Vc<EcmascriptInputTransforms>,
    ) -> Result<Vc<Box<dyn CustomModuleType>>> {
        anyhow::bail!("Go imports don't support Ecmascript transforms");
    }
}

/// Every `.go` file of a package resolves to the package's one module. For a platform `next`
/// doesn't ship the addon for, the import is a build error.
#[turbo_tasks::function]
async fn go_import_module(
    project: ResolvedVc<Project>,
    source: ResolvedVc<Box<dyn Source>>,
    module_asset_context: ResolvedVc<ModuleAssetContext>,
    async_only: bool,
) -> Result<Vc<Box<dyn Module>>> {
    let path = source.ident().await?.path.clone();
    let directory = path.parent();
    let session = go_session(project).await?.await?;
    let (goos, goarch) = (&session.go_context.goos, &session.go_context.goarch);
    if !SUPPORTED_PLATFORMS.contains(&(goos.as_str(), goarch.as_str())) {
        GoImportIssue {
            path,
            source: None,
            title: format!("Go imports aren't supported on {goos}/{goarch} yet").into(),
            description: format!(
                "Go packages are compiled into Node-API native addons for the target platform, \
                 which is currently supported on {}.",
                SUPPORTED_PLATFORMS
                    .iter()
                    .map(|(goos, goarch)| format!("{goos}/{goarch}"))
                    .collect::<Vec<_>>()
                    .join(", ")
            )
            .into(),
        }
        .resolved_cell()
        .emit();
        return failed_module(directory, module_asset_context, None).await;
    }
    Ok(go_package_module(
        *project,
        directory,
        *module_asset_context,
        async_only,
    ))
}

/// The target platforms supported for Go native imports (`GOOS`/`GOARCH`).
const SUPPORTED_PLATFORMS: [(&str, &str); 4] = [
    ("darwin", "arm64"),
    ("darwin", "amd64"),
    ("linux", "amd64"),
    ("linux", "arm64"),
];

/// Scans the package in `directory` and reports its problems. A clean package is compiled into
/// a C shared library, emitted to `server/chunks`, and the module is its generated JS wrapper.
#[turbo_tasks::function]
async fn go_package_module(
    project: ResolvedVc<Project>,
    directory: FileSystemPath,
    module_asset_context: ResolvedVc<ModuleAssetContext>,
    async_only: bool,
) -> Result<Vc<Box<dyn Module>>> {
    let source_root = project.project_root_path().owned().await?;
    let package = go_package(project, source_root.clone(), directory.clone(), async_only).await?;
    let GoPackage {
        exports,
        root,
        build,
        library,
    } = package;
    let library = match library {
        GoLibrary::Built(library) => library,
        GoLibrary::Problems => {
            for problem in &exports.problems {
                let file = if problem.position.file.is_empty() {
                    directory.clone()
                } else {
                    root.join(&problem.position.file)?
                };
                let title = if let Some(function) = &problem.function {
                    format!("The Go function `{function}` can't be imported")
                } else if exports.package.is_empty() {
                    format!("The Go package in {} can't be imported", directory.path)
                } else {
                    format!("The Go package `{}` can't be imported", exports.package)
                };
                let mut description = capitalize(&problem.message);
                if problem.function.is_some() {
                    description.push_str(
                        ". Arguments and results are passed as JSON. Parameters can be booleans, \
                         integers, floats, strings, and slices, arrays, string-keyed maps, \
                         structs, and pointers made of those, including types declared in the \
                         package. A function can return nothing, one such value, an error, or a \
                         value and an error. A function whose first parameter is a \
                         context.Context is async.",
                    );
                }
                let source = if problem.position.file.is_empty() {
                    None
                } else {
                    Some(issue_source(file.clone(), &problem.position).await?)
                };
                GoImportIssue {
                    path: file,
                    source,
                    title: title.into(),
                    description: description.into(),
                }
                .resolved_cell()
                .emit();
            }
            return failed_module(directory, module_asset_context, Some(build)).await;
        }
        GoLibrary::SyncFunctions => {
            let sync = exports
                .functions
                .iter()
                .filter(|function| !function.r#async)
                .collect::<Vec<_>>();
            let first = sync.first().context("no sync Go functions")?;
            let file = root.join(&first.position.file)?;
            let mut names = sync
                .iter()
                .map(|function| format!("`{}`", function.name))
                .collect::<Vec<_>>();
            let last = names.pop().context("no sync Go functions")?;
            let names = if names.is_empty() {
                format!("a sync function, {last}")
            } else {
                format!("sync functions: {} and {last}", names.join(", "))
            };
            GoImportIssue {
                path: file.clone(),
                source: Some(issue_source(file, &first.position).await?),
                title: rcstr!("App Router can only call async Go functions"),
                description: format!(
                    "The Go package `{}` has {names}. Give each exported function a \
                     context.Context as its first parameter, which makes it async: its export \
                     returns a Promise.",
                    exports.package
                )
                .into(),
            }
            .resolved_cell()
            .emit();
            return failed_module(directory, module_asset_context, Some(build)).await;
        }
        GoLibrary::Failed(message) => {
            if let Some(remaining) = emit_go_compiler_issues(&source_root, &root, &message).await? {
                GoImportIssue {
                    path: directory.clone(),
                    source: None,
                    title: format!("Unable to compile the Go package `{}`", exports.package).into(),
                    description: remaining,
                }
                .resolved_cell()
                .emit();
            }
            return failed_module(directory, module_asset_context, Some(build)).await;
        }
        GoLibrary::Retry => {
            return failed_module(directory, module_asset_context, Some(build)).await;
        }
    };

    // Where a build error about the whole package points: the file of its first function.
    let file = root.join(
        &exports
            .functions
            .first()
            .context("a Go package without functions was compiled")?
            .position
            .file,
    )?;
    let layer = Vc::upcast::<Box<dyn AssetContext>>(*module_asset_context)
        .into_trait_ref()
        .await?
        .layer();
    let library_module = GoLibraryModule {
        ident: AssetIdent::from_path(directory.join("[go library]")?)
            .with_layer(layer)
            .into_vc()
            .to_resolved()
            .await?,
        package: exports.package.clone(),
        file,
        library,
        build,
    }
    .resolved_cell();
    let next_package = get_next_package(project.project_path().owned().await?).await?;
    let native_imports = module_asset_context
        .process(
            Vc::upcast(FileSource::new(
                next_package.join("dist/esm/server/lib/native-imports.js")?,
            )),
            ReferenceType::EcmaScriptModules(EcmaScriptModulesReferenceSubType::Undefined),
        )
        .module()
        .to_resolved()
        .await?;
    let wrapper = VirtualSource::new(
        directory.join("[go package].js")?,
        AssetContent::file(
            FileContent::Content(File::from(wrapper_code(&exports.functions))).cell(),
        ),
    );
    Ok(module_asset_context
        .process(
            Vc::upcast(wrapper),
            ReferenceType::Internal(ResolvedVc::cell(
                fxindexmap! {
                    rcstr!("NATIVE_IMPORTS") => native_imports,
                    rcstr!("GO_LIBRARY") => ResolvedVc::upcast(library_module),
                }
                .into(),
            )),
        )
        .module())
}

/// The wrapper: one export per Go function, named as in Go, bound by `next`'s native-imports
/// module. A function's ID is its index in the scanner's order, by name, as in the generated
/// `main` package. Every exported function in App Router is async and returns a Promise. The
/// wrapper's own names are lowercase, so no Go export, which starts with an uppercase letter,
/// shadows them.
fn wrapper_code(functions: &[GoExportedFunction]) -> String {
    let mut code = String::from(
        r#"// Generated by Next.js: the functions of a Go package.
import { bind } from "NATIVE_IMPORTS";
import libraryPath from "GO_LIBRARY";

// The library is emitted relative to the output root.
const library = __turbopack_runtime_root__ + "/" + libraryPath;

"#,
    );
    for (id, function) in functions.iter().enumerate() {
        code.push_str(&format!(
            "export const {} = bind(library, {id});\n",
            function.name
        ));
    }
    code
}

/// The generated `main` package: the C ABI and a dispatch switch by function ID. An unnamed
/// parameter is named by its position in errors.
fn main_code(import_path: &str, functions: &[GoExportedFunction]) -> Result<String> {
    let dispatch = functions
        .iter()
        .enumerate()
        .map(|(id, function)| {
            let name = &function.name;
            let parameters = function
                .parameters
                .iter()
                .enumerate()
                .map(|(i, parameter)| match parameter.name.as_str() {
                    "" | "_" => format!("\"#{}\"", i + 1),
                    parameter => format!("\"{parameter}\""),
                })
                .collect::<Vec<_>>()
                .join(", ");
            format!(
                "\tcase {id}:\n\t\treturn \"{name}\", []string{{{parameters}}}, imported.{name}"
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    Ok(include_str!("templates/go_native_import_main.go")
        .replace(
            "\"__NEXT_GO_IMPORT_PATH__\"",
            &serde_json::to_string(import_path)?,
        )
        .replace("\t// __NEXT_GO_DISPATCH__", &dispatch))
}

/// The module of a package that can't be imported (or needs a watch-mode retry). Carries the
/// Go build validation token when one exists so publication-boundary validation can detect edits
/// and retry before watcher delivery.
async fn failed_module(
    directory: FileSystemPath,
    module_asset_context: ResolvedVc<ModuleAssetContext>,
    build: Option<ResolvedVc<GoBundleResult>>,
) -> Result<Vc<Box<dyn Module>>> {
    let layer = Vc::upcast::<Box<dyn AssetContext>>(*module_asset_context)
        .into_trait_ref()
        .await?
        .layer();
    Ok(Vc::upcast(
        GoFailedModule {
            ident: AssetIdent::from_path(directory.join("[go package].js")?)
                .with_layer(layer)
                .into_vc()
                .to_resolved()
                .await?,
            build,
        }
        .cell(),
    ))
}

struct GoPackage {
    exports: ReadRef<GoExports>,
    /// The root that the scan's file names are relative to.
    root: FileSystemPath,
    build: ResolvedVc<GoBundleResult>,
    library: GoLibrary,
}

enum GoLibrary {
    Built(ResolvedVc<FileContent>),
    /// The scan found problems, so the package wasn't compiled.
    Problems,
    /// The package has sync functions, and the importer can only call async ones, so the package
    /// wasn't compiled.
    SyncFunctions,
    /// Why the package couldn't be compiled: the compiler's message, or a missing go.mod.
    Failed(RcStr),
    /// Inputs changed during analysis or compilation in watch mode; leave the retry to
    /// publication-boundary validation instead of failing the dev subscription.
    Retry,
}

async fn source_failure(
    project: ResolvedVc<Project>,
    sources: ResolvedVc<GoSourceSet>,
    session: ResolvedVc<GoBuildSession>,
    exports: ReadRef<GoExports>,
    root: FileSystemPath,
    library: GoLibrary,
) -> Result<GoPackage> {
    let build = go_source_failure(*sources, *session, rcstr!("Go package can't be imported"))
        .to_resolved()
        .await?;
    if matches!(build.await?.outcome, GoBuildOutcome::Retry) {
        ensure!(
            *project.is_watch_enabled().await?,
            "Go inputs changed during analysis; retry the build"
        );
        return Ok(GoPackage {
            exports,
            root,
            build,
            library: GoLibrary::Retry,
        });
    }
    Ok(GoPackage {
        exports,
        root,
        build,
        library,
    })
}

/// Scans the package in `directory` and, when it can be imported, compiles it, through the
/// project's Go sessions. With `async_only`, a package with sync functions can't be imported.
async fn go_package(
    project: ResolvedVc<Project>,
    source_root: FileSystemPath,
    directory: FileSystemPath,
    async_only: bool,
) -> Result<GoPackage> {
    let session = go_session(project).await?.to_resolved().await?;
    let sources = go_source_set(
        source_root,
        directory.clone(),
        GoSourceSelection::Directory,
        *session,
    )
    .to_resolved()
    .await?;
    let root = sources.await?.root.clone();
    let exports = go_exports(*sources, *session).await?;
    if !exports.problems.is_empty() {
        return source_failure(
            project,
            sources,
            session,
            exports,
            root,
            GoLibrary::Problems,
        )
        .await;
    }
    if async_only && exports.functions.iter().any(|function| !function.r#async) {
        return source_failure(
            project,
            sources,
            session,
            exports,
            root,
            GoLibrary::SyncFunctions,
        )
        .await;
    }
    // The generated `main` package imports the package by its import path, so the package has
    // to be in a module.
    let Some(module) = go_module_path(root.clone(), *session).owned().await? else {
        return source_failure(
            project,
            sources,
            session,
            exports,
            root,
            GoLibrary::Failed(
                format!(
                    "Go imports need a go.mod file in the package's directory or one of its \
                     parents within the project, but {} has none.",
                    directory.path
                )
                .into(),
            ),
        )
        .await;
    };
    let relative = if directory == root {
        ""
    } else {
        root.get_path_to(&directory)
            .context("Go package outside its module")?
    };
    if !relative.is_empty() {
        for segment in relative.split('/') {
            if segment == "internal" {
                return source_failure(
                    project,
                    sources,
                    session,
                    exports,
                    root,
                    GoLibrary::Failed(
                        format!(
                            "Go packages under `internal/` ({relative}) can't be imported from \
                             JavaScript or TypeScript. Move the package out of `internal/`, or \
                             re-export its functions from a non-internal package."
                        )
                        .into(),
                    ),
                )
                .await;
            }
            if segment == "vendor" || !is_go_import_path_element(segment) {
                return source_failure(
                    project,
                    sources,
                    session,
                    exports,
                    root,
                    GoLibrary::Failed(
                        format!(
                            "The directory `{relative}` isn't a valid Go import path (invalid \
                             segment `{segment}`). Move the Go package out of directories with \
                             characters Go doesn't allow in import paths (such as `(group)`, \
                             `[id]`, `@slot`, spaces, or `vendor/`)."
                        )
                        .into(),
                    ),
                )
                .await;
            }
        }
    }
    let import_path: RcStr = if relative.is_empty() {
        module
    } else {
        format!("{module}/{relative}").into()
    };
    let main = main_code(&import_path, &exports.functions)?;
    let build = go_shared_library_from_sources(
        *sources,
        *session,
        import_path,
        rcstr!(MAIN_MODULE),
        main.into(),
    )
    .to_resolved()
    .await?;
    let result = build.await?;
    // A stale compile invalidates this task. In watch mode, leave the retry to request-side
    // validation instead of failing the development change subscription.
    if matches!(result.outcome, GoBuildOutcome::Retry) || !result.is_current().await? {
        ensure!(
            *project.is_watch_enabled().await?,
            "Go inputs changed during compilation; retry the build"
        );
        return Ok(GoPackage {
            exports,
            root,
            build,
            library: GoLibrary::Retry,
        });
    }
    let library = match &result.outcome {
        GoBuildOutcome::Success(content) => GoLibrary::Built(*content),
        GoBuildOutcome::Failed(message) => GoLibrary::Failed(message.clone()),
        GoBuildOutcome::Retry => unreachable!(),
        GoBuildOutcome::Cancelled => bail!("Go compilation cancelled"),
    };
    Ok(GoPackage {
        exports,
        root,
        build,
        library,
    })
}

/// Placeholder module for a Go package that failed to compile or needs a watch-mode retry.
/// Uses `EcmascriptExports::Unknown` so the importer's named imports aren't checked against it.
#[turbo_tasks::value]
struct GoFailedModule {
    /// `<package directory>/[go package].js`.
    ident: ResolvedVc<AssetIdent>,
    build: Option<ResolvedVc<GoBundleResult>>,
}

#[turbo_tasks::value_impl]
impl Module for GoFailedModule {
    #[turbo_tasks::function]
    fn ident(&self) -> Vc<AssetIdent> {
        *self.ident
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<OptionSource> {
        Vc::cell(None)
    }

    #[turbo_tasks::function]
    fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
        ModuleSideEffects::SideEffectful.cell()
    }
}

#[turbo_tasks::value_impl]
impl ChunkableModule for GoFailedModule {
    #[turbo_tasks::function]
    fn as_chunk_item(
        self: ResolvedVc<Self>,
        module_graph: ResolvedVc<ModuleGraph>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    ) -> Vc<Box<dyn ChunkItem>> {
        ecmascript_chunk_item(ResolvedVc::upcast(self), module_graph, chunking_context)
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkPlaceable for GoFailedModule {
    #[turbo_tasks::function]
    fn get_exports(self: Vc<Self>) -> Vc<EcmascriptExports> {
        EcmascriptExports::Unknown.cell()
    }

    #[turbo_tasks::function]
    fn chunk_item_content(
        self: Vc<Self>,
        _chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
        _async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Vc<EcmascriptChunkItemContent> {
        EcmascriptChunkItemContent {
            inner_code: "throw new Error(\"The Go package couldn't be compiled\");".into(),
            ..Default::default()
        }
        .cell()
    }
}

/// Exports the path of the package's compiled `.node` addon at runtime, relative to the output
/// root. The addon is emitted with the chunks that include this module, so a trace of the route's
/// output includes it.
#[turbo_tasks::value]
struct GoLibraryModule {
    /// `<package directory>/[go library]`.
    ident: ResolvedVc<AssetIdent>,
    package: RcStr,
    /// A source file of the package.
    file: FileSystemPath,
    library: ResolvedVc<FileContent>,
    build: ResolvedVc<GoBundleResult>,
}

#[turbo_tasks::value_impl]
impl GoLibraryModule {
    #[turbo_tasks::function]
    fn library_asset(
        &self,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    ) -> Vc<GoLibraryAsset> {
        GoLibraryAsset {
            package: self.package.clone(),
            library: self.library,
            chunking_context,
        }
        .cell()
    }
}

#[turbo_tasks::value_impl]
impl Module for GoLibraryModule {
    #[turbo_tasks::function]
    fn ident(&self) -> Vc<AssetIdent> {
        *self.ident
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<OptionSource> {
        Vc::cell(None)
    }

    #[turbo_tasks::function]
    fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
        // It only exports a path.
        ModuleSideEffects::SideEffectFree.cell()
    }
}

#[turbo_tasks::value_impl]
impl ChunkableModule for GoLibraryModule {
    #[turbo_tasks::function]
    fn as_chunk_item(
        self: ResolvedVc<Self>,
        module_graph: ResolvedVc<ModuleGraph>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    ) -> Vc<Box<dyn ChunkItem>> {
        ecmascript_chunk_item(ResolvedVc::upcast(self), module_graph, chunking_context)
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkPlaceable for GoLibraryModule {
    #[turbo_tasks::function]
    fn get_exports(self: Vc<Self>) -> Vc<EcmascriptExports> {
        EcmascriptExports::Value.cell()
    }

    #[turbo_tasks::function]
    async fn chunk_item_content(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
        _async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>> {
        let path = self.library_asset(chunking_context).path().await?;
        let output_root = chunking_context.output_root().await?;
        let path = output_root
            .get_path_to(&path)
            .context("the Go library isn't in the output root")?;
        Ok(EcmascriptChunkItemContent {
            inner_code: format!("{TURBOPACK_EXPORT_VALUE}({});", StringifyJs(path)).into(),
            ..Default::default()
        }
        .cell())
    }

    #[turbo_tasks::function]
    async fn chunk_item_output_assets(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
    ) -> Result<Vc<OutputAssetsWithReferenced>> {
        let asset = self.library_asset(chunking_context).to_resolved().await?;
        if let Some(sys_path) = to_sys_path(asset.path().owned().await?).await? {
            ensure!(
                !self.await?.build.await?.is_input(&sys_path)?,
                "native output would overwrite a Go input"
            );
        }
        Ok(OutputAssetsWithReferenced::from_assets(Vc::cell(vec![
            ResolvedVc::upcast(asset),
        ])))
    }
}

/// The emitted library, in `server/chunks`. Its name has a hash of its content, so a new build
/// writes a new file rather than overwriting one a running server may have loaded, which macOS
/// punishes by killing the process. It doesn't ask the chunking context for `chunk_path`, as
/// `turbopack-wasm`'s asset does: the server's (Node) chunking context names that path by the
/// asset's ident alone, which stays the same across rebuilds. Nor is it in the chunking
/// context's chunk root: pages' and route handlers' chunks are in different directories, and a
/// copy in each would load a second Go runtime into the process.
#[turbo_tasks::value]
struct GoLibraryAsset {
    package: RcStr,
    library: ResolvedVc<FileContent>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for GoLibraryAsset {}

#[turbo_tasks::value_impl]
impl OutputAsset for GoLibraryAsset {
    #[turbo_tasks::function]
    async fn path(&self) -> Result<Vc<FileSystemPath>> {
        let hash = AssetContent::file(*self.library)
            .hash(no_hash_salt(), HashAlgorithm::Xxh3Hash128Hex)
            .await?;
        let name = format!("go-{}-{hash}.node", self.package);
        Ok(self
            .chunking_context
            .output_root()
            .await?
            .join("server/chunks")?
            .join(&name)?
            .cell())
    }
}

#[turbo_tasks::value_impl]
impl Asset for GoLibraryAsset {
    #[turbo_tasks::function]
    async fn content(&self) -> Result<Vc<AssetContent>> {
        Ok(AssetContent::file(*self.library))
    }
}

#[turbo_tasks::value(transparent)]
pub(crate) struct GoImportBuilds(pub Vec<ResolvedVc<GoBundleResult>>);

/// Collects the Go build validation tokens for all imported Go packages reachable from
/// `module_graph`, and enforces the current one-Go-package-per-app limit.
///
/// Only one Go package per app is supported so far. Each package's library carries its own Go
/// runtime, and Go doesn't support two in one process; under `next start`, every route shares
/// one. So when `module_graph` imports more than one package, every package is a build error,
/// naming them all: none of them is the one that's allowed.
#[turbo_tasks::function]
pub(crate) async fn collect_go_import_builds(
    module_graph: Vc<ModuleGraph>,
) -> Result<Vc<GoImportBuilds>> {
    let mut packages = FxIndexMap::default();
    let mut builds = FxIndexSet::default();
    for layer in module_graph.iter_graphs().await?.iter() {
        let layer = layer.connect();
        for module in layer.await?.iter_reachable_modules()? {
            if let Some(library) = ResolvedVc::try_downcast_type::<GoLibraryModule>(module) {
                let library = library.await?;
                let directory = library.ident.await?.path.parent();
                packages
                    .entry(directory)
                    .or_insert_with(|| (library.package.clone(), library.file.clone()));
                builds.insert(library.build);
            } else if let Some(failed) = ResolvedVc::try_downcast_type::<GoFailedModule>(module)
                && let Some(build) = failed.await?.build
            {
                builds.insert(build);
            }
        }
    }
    if packages.len() >= 2 {
        packages.sort_by(|a, _, b, _| a.path.cmp(&b.path));
        let mut list = packages
            .iter()
            .map(|(directory, (package, _))| format!("`{package}` in {}", directory.path))
            .collect::<Vec<_>>();
        let last = list.pop().context("no Go packages")?;
        let list = format!("{} and {last}", list.join(", "));
        for (_, file) in packages.into_values() {
            GoImportIssue {
                path: file,
                source: None,
                title: rcstr!("Only one Go package per app is supported so far"),
                description: format!(
                    "The app imports the Go packages {list}. Each package becomes a library with \
                     its own Go runtime, and one process can't load two. Move the functions into \
                     one package."
                )
                .into(),
            }
            .resolved_cell()
            .emit();
        }
    }
    Ok(Vc::cell(builds.into_iter().collect()))
}

/// Where an issue about a Go declaration at `position` in `file` points.
async fn issue_source(file: FileSystemPath, position: &GoSourcePosition) -> Result<IssueSource> {
    Ok(IssueSource::from_single_line_col(
        ResolvedVc::upcast(FileSource::new(file).to_resolved().await?),
        SourcePos {
            line: position.line.saturating_sub(1),
            column: position.column.saturating_sub(1),
        },
    ))
}

fn capitalize(message: &str) -> String {
    let mut chars = message.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

#[turbo_tasks::value]
struct GoImportIssue {
    path: FileSystemPath,
    source: Option<IssueSource>,
    title: RcStr,
    description: RcStr,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for GoImportIssue {
    fn stage(&self) -> IssueStage {
        IssueStage::ProcessModule
    }
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }
    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.path.clone())
    }
    fn source(&self) -> Option<IssueSource> {
        self.source
    }
    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(self.title.clone()))
    }
    async fn description(&self) -> Result<Option<StyledString>> {
        Ok(Some(StyledString::Text(self.description.clone())))
    }
}

#[cfg(test)]
mod tests {
    use turbopack_go::GoParameter;

    use super::*;

    fn function(name: &str, parameters: &[&str], r#async: bool) -> GoExportedFunction {
        GoExportedFunction {
            name: name.into(),
            parameters: parameters
                .iter()
                .map(|parameter| GoParameter {
                    name: (*parameter).into(),
                    r#type: RcStr::default(),
                })
                .collect(),
            results: vec![],
            r#async,
            position: GoSourcePosition {
                file: rcstr!("lib.go"),
                offset: 0,
                line: 1,
                column: 1,
            },
        }
    }

    // Exported Go names can be JS globals. The wrapper's own names are lowercase, so the
    // exports don't shadow anything it uses.
    #[test]
    fn wrapper_exports_functions_named_like_js_globals() {
        let functions =
            ["Error", "JSON", "Object", "Promise"].map(|name| function(name, &[], true));
        assert_eq!(
            wrapper_code(&functions),
            r#"// Generated by Next.js: the functions of a Go package.
import { bind } from "NATIVE_IMPORTS";
import libraryPath from "GO_LIBRARY";

// The library is emitted relative to the output root.
const library = __turbopack_runtime_root__ + "/" + libraryPath;

export const Error = bind(library, 0);
export const JSON = bind(library, 1);
export const Object = bind(library, 2);
export const Promise = bind(library, 3);
"#
        );
    }
}
