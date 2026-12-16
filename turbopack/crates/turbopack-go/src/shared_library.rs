//! Temporary `go.work` workspace for `-buildmode=c-shared` builds.
//! Uses a generated `go.work` joining a temporary `main` module with the application's module
//! rather than `-overlay`, because cgo requires the package directory to exist on disk.
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use crate::{GoBuildContext, process};

pub(crate) struct Workspace {
    pub(crate) temp: tempfile::TempDir,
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
    // Go resolves the working directory's module by its real path.
    let package = std::fs::canonicalize(temp.path())?.join("main");
    std::fs::create_dir(&package)?;
    std::fs::write(
        package.join("go.mod"),
        format!("module {main_module}\n\ngo 1.24\n"),
    )?;
    std::fs::write(package.join("main.go"), main)?;
    // A workspace's `go` version must be at least each module's; the local toolchain version is.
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

// cgo is required for the generated main package's C exports.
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
