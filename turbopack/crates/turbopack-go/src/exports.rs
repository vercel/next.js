//! Cached export signature queries backed by `exports.go`.
use std::path::Path;

use anyhow::Result;
use serde::Deserialize;
use turbo_rcstr::RcStr;
use turbo_tasks::{ResolvedVc, Vc};

use crate::{
    GoBuildSession, GoSourcePosition, GoSourceSet,
    analysis::{GoHostTool, run_host_tool},
};

#[turbo_tasks::value(shared)]
#[derive(Clone, Debug, Deserialize)]
pub struct GoExports {
    pub package: RcStr,
    pub functions: Vec<GoExportedFunction>,
    pub problems: Vec<GoExportProblem>,
}

#[turbo_tasks::value(shared)]
#[derive(Clone, Debug, Deserialize)]
pub struct GoExportedFunction {
    pub name: RcStr,
    pub parameters: Vec<GoParameter>,
    pub results: Vec<RcStr>,
    /// True when the first parameter is written as `context.Context` (omitted from `parameters`).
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
    #[serde(default)]
    pub function: Option<RcStr>,
    pub message: RcStr,
    pub position: GoSourcePosition,
}

/// Scans the package in `sources` using `host_session`'s target GOOS/GOARCH/tags with cgo enabled.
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
