//! Cached signature queries: the exported functions of one package and whether each can be
//! called with JSON arguments and results. Its tool, `exports.go`, is a host
//! tool built and run by `analysis.rs`, like `declarations.go`.
use std::path::Path;

use anyhow::Result;
use serde::Deserialize;
use turbo_rcstr::RcStr;
use turbo_tasks::{ResolvedVc, Vc};

use crate::{
    GoBuildSession, GoSourcePosition, GoSourceSet,
    analysis::{GoHostTool, run_host_tool},
};

/// The exported functions of one package, type-checked from its sources alone, and the
/// reasons any of them can't be called with JSON arguments and results. See `exports.go`
/// for the supported types.
#[turbo_tasks::value(shared)]
#[derive(Clone, Debug, Deserialize)]
pub struct GoExports {
    /// The package name, empty when the sources didn't parse.
    pub package: RcStr,
    /// Exported package-level functions whose signatures are supported, sorted by name.
    pub functions: Vec<GoExportedFunction>,
    /// Unsupported exported functions, a package without exported functions, syntax errors,
    /// mismatched package clauses and dot imports.
    pub problems: Vec<GoExportProblem>,
}

#[turbo_tasks::value(shared)]
#[derive(Clone, Debug, Deserialize)]
pub struct GoExportedFunction {
    pub name: RcStr,
    pub parameters: Vec<GoParameter>,
    /// Result types; a final `error` result is included.
    pub results: Vec<RcStr>,
    /// Whether the function's first parameter is a `context.Context`, which `parameters`
    /// leaves out. An async function runs on a goroutine of its own.
    pub r#async: bool,
    pub position: GoSourcePosition,
}

#[turbo_tasks::value(shared)]
#[derive(Clone, Debug, Deserialize)]
pub struct GoParameter {
    pub name: RcStr,
    pub r#type: RcStr,
}

#[turbo_tasks::value(shared)]
#[derive(Clone, Debug, Deserialize)]
pub struct GoExportProblem {
    /// The exported function the problem is about, if any.
    #[serde(default)]
    pub function: Option<RcStr>,
    pub message: RcStr,
    pub position: GoSourcePosition,
}

/// Scans the package that `sources` hold, applying build constraints for `host_session`'s target
/// OS, architecture, and build tags (with cgo enabled, as for shared library compilation).
#[turbo_tasks::function]
pub async fn go_exports(
    sources: ResolvedVc<GoSourceSet>,
    host_session: ResolvedVc<GoBuildSession>,
) -> Result<Vc<GoExports>> {
    let go_context = &host_session.await?.go_context;
    let input = serde_json::to_vec(&sources.await?.files)?;
    let arguments = [
        format!("-goos={}", go_context.goos),
        format!("-goarch={}", go_context.goarch),
        format!("-tags={}", go_context.tags),
    ];
    let arguments: Vec<&Path> = arguments.iter().map(Path::new).collect();
    let stdout = run_host_tool(host_session, GoHostTool::Exports, &arguments, &input).await?;
    Ok(serde_json::from_slice::<GoExports>(&stdout)?.cell())
}
