//! Cached signature queries: the exported functions of one package and whether each can be
//! called with JSON arguments and results. Its tool, `exports.go`, is a host
//! tool built and run by `analysis.rs`, like `declarations.go`.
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

/// Scans the package that `sources` hold. Build constraints are applied for the host with no
/// build tags, whatever tags `host_session` builds with.
#[turbo_tasks::function]
pub async fn go_exports(
    sources: ResolvedVc<GoSourceSet>,
    host_session: ResolvedVc<GoBuildSession>,
) -> Result<Vc<GoExports>> {
    let input = serde_json::to_vec(&sources.await?.files)?;
    let stdout = run_host_tool(host_session, GoHostTool::Exports, &[], &input).await?;
    Ok(serde_json::from_slice::<GoExports>(&stdout)?.cell())
}
