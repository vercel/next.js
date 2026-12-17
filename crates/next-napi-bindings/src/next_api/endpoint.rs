use std::{ops::Deref, sync::Arc};

use anyhow::Result;
use futures_util::TryFutureExt;
use napi::{
    Env,
    bindgen_prelude::{External, FunctionRef},
};
use napi_derive::napi;
use next_api::{
    operation::OptionEndpoint,
    paths::AssetPath,
    route::{
        Endpoint, EndpointOutputPaths, ModuleGraphs, WrittenEndpoint,
        endpoint_client_changed_operation, endpoint_lazy_changed_operation,
        endpoint_server_changed_operation, endpoint_write_to_disk_operation,
        read_with_validated_endpoint,
    },
};
use tracing::Instrument;
use turbo_rcstr::RcStr;
use turbo_tasks::{
    Effects, FixintU64, OperationVc, ReadRef, Vc, read_strongly_consistent_and_apply_effects,
};
use turbopack_core::issue::{IssueFilter, IssueSeverity, PlainIssue};

use crate::next_api::utils::{
    DetachedVc, NapiIssue, SubscriptionTask, TurbopackResult, get_issues,
    strongly_consistent_catch_collectables, subscribe_to_changes,
};

#[napi(object)]
#[derive(Default)]
pub struct NapiEndpointConfig {}

#[napi(object)]
#[derive(Default)]
pub struct NapiAssetPath {
    pub path: RcStr,
    pub content_hash: RcStr,
}

impl From<AssetPath> for NapiAssetPath {
    fn from(asset_path: AssetPath) -> Self {
        Self {
            path: asset_path.path,
            content_hash: asset_path.content_hash,
        }
    }
}

#[napi(object)]
#[derive(Default)]
pub struct NapiWrittenEndpoint {
    pub r#type: String,
    pub entry_path: Option<String>,
    pub server_hmr_entry_paths: Vec<String>,
    pub client_paths: Vec<String>,
    pub server_paths: Vec<NapiAssetPath>,
    pub config: NapiEndpointConfig,
}

impl From<Option<WrittenEndpoint>> for NapiWrittenEndpoint {
    fn from(written_endpoint: Option<WrittenEndpoint>) -> Self {
        let native_build_succeeded = written_endpoint
            .as_ref()
            .is_some_and(WrittenEndpoint::native_build_succeeded);
        let Some(WrittenEndpoint { output_paths, .. }) = written_endpoint else {
            return Self {
                r#type: "none".to_string(),
                ..Default::default()
            };
        };
        match output_paths {
            EndpointOutputPaths::Native { entry_path } => Self {
                r#type: "native".to_string(),
                // A failed build still has stable path metadata, but must never admit a
                // request using a stale descriptor from a previous successful build.
                entry_path: native_build_succeeded.then(|| entry_path.into_owned()),
                ..Default::default()
            },
            EndpointOutputPaths::NodeJs {
                server_entry_path,
                server_hmr_entry_paths,
                server_paths,
                client_paths,
            } => Self {
                r#type: "nodejs".to_string(),
                entry_path: Some(server_entry_path.into_owned()),
                server_hmr_entry_paths: server_hmr_entry_paths
                    .into_iter()
                    .map(String::from)
                    .collect(),
                client_paths: client_paths.into_iter().map(From::from).collect(),
                server_paths: server_paths.into_iter().map(From::from).collect(),
                ..Default::default()
            },
            EndpointOutputPaths::Edge {
                server_paths,
                client_paths,
            } => Self {
                r#type: "edge".to_string(),
                client_paths: client_paths.into_iter().map(From::from).collect(),
                server_paths: server_paths.into_iter().map(From::from).collect(),
                ..Default::default()
            },
            EndpointOutputPaths::NotFound => Self {
                r#type: "none".to_string(),
                ..Default::default()
            },
        }
    }
}

// NOTE(alexkirsz) We go through an extra layer of indirection here because of
// two factors:
// 1. rustc currently has a bug where using a dyn trait as a type argument to
//    some async functions (in this case `endpoint_write_to_disk`) can cause
//    higher-ranked lifetime errors. See https://github.com/rust-lang/rust/issues/102211
// 2. the type_complexity clippy lint.
pub struct ExternalEndpoint(pub DetachedVc<OptionEndpoint>);

impl Deref for ExternalEndpoint {
    type Target = DetachedVc<OptionEndpoint>;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

/// Build an `IssueFilter` by reading the project from the endpoint's
/// `OperationVc<OptionEndpoint>` and extracting ignore rules from its config.
///
/// If the upstream endpoint operation fails to resolve (e.g. because the build
/// graph cannot be evaluated transiently — for example during a mid-session
/// `node_modules` reshuffle), this falls back to a default filter rather than
/// propagating the error.  In this scenario we believe the caller will already be observing the
/// same error
async fn issue_filter_from_endpoint(
    endpoint_op: OperationVc<OptionEndpoint>,
) -> ReadRef<IssueFilter> {
    if let Ok(ep_option) = endpoint_op.connect().await
        && let Some(ep) = &*ep_option
        && let Ok(filter) = ep.project().issue_filter().await
    {
        filter
    } else {
        ReadRef::new_owned(IssueFilter::warnings_and_foreign_errors())
    }
}

/// The graphs that the endpoint was compiled with, for the import traces of its issues.
#[turbo_tasks::function]
async fn module_graphs_of_endpoint(
    endpoint_op: OperationVc<OptionEndpoint>,
) -> Result<Vc<ModuleGraphs>> {
    Ok(match *endpoint_op.connect().await? {
        Some(endpoint) => endpoint.module_graphs(),
        None => Vc::cell(vec![]),
    })
}

#[turbo_tasks::value(serialization = "skip")]
struct WrittenEndpointWithIssues {
    written: Option<ReadRef<WrittenEndpoint>>,
    issues: Arc<Vec<ReadRef<PlainIssue>>>,
    effects: Arc<Effects>,
}

#[turbo_tasks::function(operation, root)]
async fn get_written_endpoint_with_issues_operation(
    endpoint_op: OperationVc<OptionEndpoint>,
) -> Result<Vc<WrittenEndpointWithIssues>> {
    let write_to_disk_op = endpoint_write_to_disk_operation(endpoint_op);
    let filter = issue_filter_from_endpoint(endpoint_op).await;
    let (written, issues, effects) = strongly_consistent_catch_collectables(
        write_to_disk_op,
        &filter,
        Some(module_graphs_of_endpoint(endpoint_op)),
    )
    .await?;
    Ok(WrittenEndpointWithIssues {
        written,
        issues,
        effects,
    }
    .cell())
}

#[tracing::instrument(level = "info", name = "write endpoint to disk", skip_all)]
#[napi]
pub async fn endpoint_write_to_disk(
    #[napi(ts_arg_type = "{ __napiType: \"Endpoint\" }")] endpoint: &External<ExternalEndpoint>,
) -> napi::Result<TurbopackResult<NapiWrittenEndpoint>> {
    let ctx = endpoint.turbopack_ctx();
    let endpoint_op = ****endpoint;
    let (written, issues) = ctx
        .turbo_tasks()
        .run(async move {
            let written_entrypoint_with_issues_op =
                get_written_endpoint_with_issues_operation(endpoint_op);
            let read = read_with_validated_endpoint(
                || {
                    read_strongly_consistent_and_apply_effects(
                        written_entrypoint_with_issues_op,
                        |v| &v.effects,
                    )
                },
                |value| value.written.as_deref(),
            )
            .await?;
            let WrittenEndpointWithIssues {
                written, issues, ..
            } = &*read;
            Ok((written.clone(), issues.clone()))
        })
        .or_else(|e| ctx.throw_turbopack_internal_result(&e.into()))
        .await?;
    Ok(TurbopackResult {
        result: NapiWrittenEndpoint::from(written.map(ReadRef::into_owned)),
        issues: issues.iter().map(|i| NapiIssue::from(&**i)).collect(),
    })
}

#[tracing::instrument(level = "info", name = "get server-side endpoint changes", skip_all)]
#[napi(ts_return_type = "{ __napiType: \"RootTask\" }")]
pub fn endpoint_server_changed_subscribe(
    env: Env,
    #[napi(ts_arg_type = "{ __napiType: \"Endpoint\" }")] endpoint: &External<ExternalEndpoint>,
    issues: bool,
    #[napi(ts_arg_type = "(err: Error, value: TurbopackResult<undefined>) => void")]
    func: FunctionRef<TurbopackResult<()>, ()>,
) -> napi::Result<External<SubscriptionTask>> {
    let turbopack_ctx = endpoint.turbopack_ctx().clone();
    let endpoint = ****endpoint;
    subscribe_to_changes(
        turbopack_ctx,
        &env,
        &func,
        move || {
            async move {
                let issues_and_diags_op = subscribe_issues_and_diags_operation(endpoint, issues);
                let result =
                    read_strongly_consistent_and_apply_effects(issues_and_diags_op, |v| &v.effects)
                        .await?;
                Ok(result)
            }
            .instrument(tracing::info_span!("server changes subscription"))
        },
        |ctx| {
            let EndpointIssuesAndDiags {
                changed: _,
                issues,
                effects: _,
            } = &*ctx.value;

            Ok(TurbopackResult {
                result: (),
                issues: issues.iter().map(|i| NapiIssue::from(&**i)).collect(),
            })
        },
    )
}

#[turbo_tasks::value(shared, serialization = "skip", eq = "manual")]
struct EndpointIssuesAndDiags {
    changed: Option<u64>,
    issues: Arc<Vec<ReadRef<PlainIssue>>>,
    effects: Arc<Effects>,
}

impl PartialEq for EndpointIssuesAndDiags {
    fn eq(&self, other: &Self) -> bool {
        self.changed == other.changed && self.issues == other.issues
    }
}

impl Eq for EndpointIssuesAndDiags {}

#[turbo_tasks::function(operation, root)]
async fn subscribe_issues_and_diags_operation(
    endpoint_op: OperationVc<OptionEndpoint>,
    should_include_issues: bool,
) -> Result<Vc<EndpointIssuesAndDiags>> {
    let changed_op = endpoint_server_changed_operation(endpoint_op);

    // Use catch-collectables in both branches so transient build-graph errors
    // (e.g. missing `node_modules/next` during a concurrent install) surface as
    // Issues rather than killing the subscription with a `TurbopackInternalError`.
    // When `should_include_issues` is false the caller doesn't need the Issue
    // payload, but we still need the catch path to avoid the FATAL.
    let filter = issue_filter_from_endpoint(endpoint_op).await;
    let (changed_value, issues, effects) = strongly_consistent_catch_collectables(
        changed_op,
        &filter,
        Some(module_graphs_of_endpoint(endpoint_op)),
    )
    .await?;
    Ok(EndpointIssuesAndDiags {
        changed: changed_value.map(|changed| *changed),
        issues: if should_include_issues {
            issues
        } else {
            Arc::new(vec![])
        },
        effects,
    }
    .cell())
}

/// [`endpoint_client_changed_operation`] with the error handling of the client-changed
/// subscription.
///
/// Transient build-graph errors (e.g. missing `node_modules/next` during a concurrent install) come
/// with an Issue. The server subscription (`subscribe_issues_and_diags_operation`) already reports
/// that Issue, so such an error is turned into a change here instead of a
/// `TurbopackInternalError`. Issues are only read on this failure path, so the success path keeps
/// not depending on them: we don't want to be notified when they change.
#[turbo_tasks::function(operation, root)]
async fn endpoint_client_changed_with_issues_operation(
    endpoint_op: OperationVc<OptionEndpoint>,
) -> Result<Vc<FixintU64>> {
    changed_or_error_issue(endpoint_client_changed_operation(endpoint_op), endpoint_op).await
}

/// [`endpoint_lazy_changed_operation`] with the error handling of
/// [`endpoint_client_changed_with_issues_operation`]. The lazy import's output depends on the same
/// endpoint output, so it fails with the same transient errors.
#[turbo_tasks::function(operation, root)]
async fn endpoint_lazy_changed_with_issues_operation(
    endpoint_op: OperationVc<OptionEndpoint>,
    server: bool,
    key: RcStr,
) -> Result<Vc<FixintU64>> {
    changed_or_error_issue(
        endpoint_lazy_changed_operation(endpoint_op, server, key),
        endpoint_op,
    )
    .await
}

/// Reads `changed_op`, turning an error that comes with an error Issue into a change.
async fn changed_or_error_issue(
    changed_op: OperationVc<FixintU64>,
    endpoint_op: OperationVc<OptionEndpoint>,
) -> Result<Vc<FixintU64>> {
    // Collectibles are only stable after a strongly consistent read of their source.
    let err = match changed_op.resolve().strongly_consistent().await {
        Ok(changed) => return Ok(*changed),
        Err(err) => err,
    };
    let filter = issue_filter_from_endpoint(endpoint_op).await;
    let issues = get_issues(
        changed_op,
        &filter,
        Some(module_graphs_of_endpoint(endpoint_op)),
    )
    .await?;
    if issues.iter().any(|i| i.severity <= IssueSeverity::Error) {
        Ok(Vc::cell(u64::MAX))
    } else {
        Err(err)
    }
}

#[tracing::instrument(level = "info", name = "get lazy endpoint changes", skip_all)]
#[napi(ts_return_type = "{ __napiType: \"RootTask\" }")]
pub fn endpoint_lazy_changed_subscribe(
    env: Env,
    #[napi(ts_arg_type = "{ __napiType: \"Endpoint\" }")] endpoint: &External<ExternalEndpoint>,
    server: bool,
    key: RcStr,
    #[napi(ts_arg_type = "(err: Error, value: TurbopackResult<undefined>) => void")]
    func: FunctionRef<TurbopackResult<()>, ()>,
) -> napi::Result<External<SubscriptionTask>> {
    let turbopack_ctx = endpoint.turbopack_ctx().clone();
    let endpoint_op = ****endpoint;
    subscribe_to_changes(
        turbopack_ctx,
        &env,
        &func,
        move || {
            let key = key.clone();
            async move {
                Ok(
                    *endpoint_lazy_changed_with_issues_operation(endpoint_op, server, key)
                        .read_strongly_consistent()
                        .await?,
                )
            }
            .instrument(tracing::info_span!("lazy changes subscription"))
        },
        |_| {
            Ok(TurbopackResult {
                result: (),
                issues: vec![],
            })
        },
    )
}

#[tracing::instrument(level = "info", name = "get client-side endpoint changes", skip_all)]
#[napi(ts_return_type = "{ __napiType: \"RootTask\" }")]
pub fn endpoint_client_changed_subscribe(
    env: Env,
    #[napi(ts_arg_type = "{ __napiType: \"Endpoint\" }")] endpoint: &External<ExternalEndpoint>,
    #[napi(ts_arg_type = "(err: Error, value: TurbopackResult<undefined>) => void")]
    func: FunctionRef<TurbopackResult<()>, ()>,
) -> napi::Result<External<SubscriptionTask>> {
    let turbopack_ctx = endpoint.turbopack_ctx().clone();
    let endpoint_op = ****endpoint;
    subscribe_to_changes(
        turbopack_ctx,
        &env,
        &func,
        move || {
            async move {
                let changed_op = endpoint_client_changed_with_issues_operation(endpoint_op);
                Ok(*changed_op.read_strongly_consistent().await?)
            }
            .instrument(tracing::info_span!("client changes subscription"))
        },
        |_| {
            Ok(TurbopackResult {
                result: (),
                issues: vec![],
            })
        },
    )
}
