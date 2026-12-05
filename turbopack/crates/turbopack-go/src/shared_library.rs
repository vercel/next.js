//! C shared libraries: one package of the application, called through a generated `main`
//! package that exports C functions. Discovery and compilation are `lib.rs`'s, through
//! [`GoBuildKind::SharedLibrary`](crate::GoBuildKind); this module has the generated
//! workspace they build in.
//!
//! The generated `main` package imports the application's package by its import path, so it
//! lives in a module of its own, named by the caller, in a temporary directory. A generated
//! `go.work` joins that module and the application's module into one workspace, so the import
//! resolves without changing the application's `go.mod` or writing into the project. An
//! `-overlay` can't add the package instead: cgo runs in the package's directory, which has to
//! exist on disk.
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use turbo_rcstr::RcStr;
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{FileContent, FileSystemPath, to_sys_path};

use crate::{GoBuildContext, GoBuildSession, ModuleConfig, mod_edit_json, process};

/// The file name of the generated `main` package's source.
const GENERATED_MAIN: &str = "main.go";

/// The module path declared by `go.mod` in `root`, as `go mod edit -json` reads it, or `None`
/// when there's no `go.mod`.
#[turbo_tasks::function]
pub async fn go_module_path(
    root: FileSystemPath,
    session: ResolvedVc<GoBuildSession>,
) -> Result<Vc<Option<RcStr>>> {
    // Read through the filesystem, so that the task depends on the file.
    if !matches!(
        &*root.join("go.mod")?.read().await?,
        FileContent::Content(_)
    ) {
        return Ok(Vc::cell(None));
    }
    let project = to_sys_path(root)
        .await?
        .context("Go inputs require a disk filesystem")?;
    let go_context = session.await?.go_context.clone();
    let config: ModuleConfig = serde_json::from_str(&mod_edit_json(&project, &go_context).await?)?;
    let module = config
        .module
        .map(|module| module.path)
        .filter(|path| !path.is_empty())
        .context("go.mod declares no module path")?;
    Ok(Vc::cell(Some(module.into())))
}

/// A generated workspace: the generated module's directory and the `go.work` that joins it
/// with the application's module.
pub(crate) struct Workspace {
    pub(crate) temp: tempfile::TempDir,
    /// The generated module's directory, where its commands run.
    pub(crate) package: PathBuf,
    work: PathBuf,
}

pub(crate) fn workspace(
    project: &Path,
    go_version: &str,
    main_module: &str,
    main: &str,
) -> Result<Workspace> {
    let temp = tempfile::Builder::new()
        .prefix("turbopack-go-shared-library-")
        .tempdir()?;
    // Go finds the module of its working directory by its real path.
    let package = std::fs::canonicalize(temp.path())?.join("main");
    std::fs::create_dir(&package)?;
    std::fs::write(
        package.join("go.mod"),
        format!("module {main_module}\n\ngo 1.24\n"),
    )?;
    std::fs::write(package.join(GENERATED_MAIN), main)?;
    // A workspace's `go` version must be at least each module's. The local toolchain's version
    // is, since GOTOOLCHAIN=local rejects a module that needs a newer one.
    let version = go_version
        .strip_prefix("go")
        .and_then(|version| version.split_whitespace().next())
        .context("unexpected Go version")?;
    let work = package.with_file_name("go.work");
    std::fs::write(
        &work,
        format!(
            "go {version}\n\nuse (\n\t{}\n\t{}\n)\n",
            serde_json::to_string(project.to_str().context("non-UTF8 Go project")?)?,
            serde_json::to_string(package.to_str().context("non-UTF8 temporary directory")?)?,
        ),
    )?;
    Ok(Workspace {
        temp,
        package,
        work,
    })
}

// The workspace's commands run with cgo, which the generated `main` package needs for its C
// exports. `CC` isn't passed through, so the C compiler is Go's default for the target on the
// session's PATH.
pub(crate) fn workspace_command(
    go_context: &GoBuildContext,
    workspace: &Workspace,
) -> process::Command {
    let mut command = go_context.command(&workspace.package);
    command
        .env("CGO_ENABLED", "1")
        .env("GOWORK", &workspace.work);
    command
}
