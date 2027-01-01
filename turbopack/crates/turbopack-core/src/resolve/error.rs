use anyhow::Result;
use async_trait::async_trait;
use turbo_rcstr::RcStr;
use turbo_tasks::{PrettyPrintError, ResolvedVc, Vc};
use turbo_tasks_fs::FileSystemPath;

use crate::{
    issue::{
        Issue, IssueExt, IssueSeverity, IssueSource, IssueStage, StyledString,
        resolve::ResolvingIssue,
    },
    reference_type::{EcmaScriptModulesReferenceSubType, ReferenceType, UrlReferenceSubType},
    resolve::{
        ModuleResolveResult, ModuleResolveResultItem, ResolveErrorMode, ResolveResult,
        options::ResolveOptions, parse::Request, pattern::Pattern,
    },
};

pub async fn handle_resolve_error(
    result: Vc<ModuleResolveResult>,
    reference_type: ReferenceType,
    origin_path: FileSystemPath,
    request: Vc<Request>,
    resolve_options: Vc<ResolveOptions>,
    error_mode: ResolveErrorMode,

    source: Option<IssueSource>,
) -> Result<Vc<ModuleResolveResult>> {
    handle_resolve_result(
        Ok(result),
        reference_type,
        origin_path,
        request,
        resolve_options,
        error_mode,
        source,
    )
    .await
}

/// Like [`handle_resolve_error`], for a resolution that ran inline (such as
/// [`crate::context::AssetContext::resolve_asset`]) and so can fail before it produces a result.
/// That error is reported the same way as a failed result.
pub async fn handle_resolve_result(
    result: Result<Vc<ModuleResolveResult>>,
    reference_type: ReferenceType,
    origin_path: FileSystemPath,
    request: Vc<Request>,
    resolve_options: Vc<ResolveOptions>,
    error_mode: ResolveErrorMode,
    source: Option<IssueSource>,
) -> Result<Vc<ModuleResolveResult>> {
    let result = match result {
        Ok(result) => result.await.map(|result_ref| (result, result_ref)),
        Err(err) => Err(err),
    };
    Ok(match result {
        Ok((result, result_ref)) => {
            if result_ref.is_unresolvable() {
                emit_unresolvable_issue(
                    error_mode,
                    &origin_path,
                    reference_type,
                    request,
                    resolve_options,
                    source,
                )
                .await?;
            }

            // A file that no module type applies to has no module in the module graph, so
            // no import trace leads to it. Keep the location of the import with it, so that
            // it is reported there if it turns out to be needed as a module.
            let result = if let Some(source) = source
                && result_ref.primary.iter().any(|(_, item)| {
                    matches!(item, ModuleResolveResultItem::Unknown { import: None, .. })
                }) {
                ModuleResolveResult {
                    primary: result_ref
                        .primary
                        .iter()
                        .map(|(key, item)| {
                            (
                                key.clone(),
                                match item {
                                    ModuleResolveResultItem::Unknown {
                                        source: file,
                                        import: None,
                                    } => ModuleResolveResultItem::Unknown {
                                        source: *file,
                                        import: Some(source),
                                    },
                                    item => item.clone(),
                                },
                            )
                        })
                        .collect(),
                    affecting_sources: result_ref.affecting_sources.clone(),
                }
                .cell()
            } else {
                result
            };

            handle_item_issues(result_ref.errors(), &origin_path, source).await?;

            result
        }
        Err(err) => {
            emit_resolve_error_issue(
                error_mode,
                &origin_path,
                reference_type,
                request,
                resolve_options,
                err,
                source,
            )
            .await?;
            *ModuleResolveResult::unresolvable()
        }
    })
}

/// Like [`handle_resolve_result`], for a [`ResolveResult`]: reports an unresolvable or failed
/// resolve as an issue according to `error_mode`, and turns a failure into an unresolvable result.
///
/// Takes a `Result` so that an error from resolving inline (see [`resolve`](super::resolve)) is
/// reported the same way as one from reading a resolve task's result.
pub async fn handle_resolve_source_error(
    result: Result<Vc<ResolveResult>>,
    reference_type: ReferenceType,
    origin_path: FileSystemPath,
    request: Vc<Request>,
    resolve_options: Vc<ResolveOptions>,
    error_mode: ResolveErrorMode,
    source: Option<IssueSource>,
) -> Result<Vc<ResolveResult>> {
    let result = match result {
        Ok(result) => result.await.map(|result_ref| (result, result_ref)),
        Err(err) => Err(err),
    };
    Ok(match result {
        Ok((result, result_ref)) => {
            if result_ref.is_unresolvable() {
                emit_unresolvable_issue(
                    error_mode,
                    &origin_path,
                    reference_type,
                    request,
                    resolve_options,
                    source,
                )
                .await?;
            }

            handle_item_issues(result_ref.errors(), &origin_path, source).await?;

            result
        }
        Err(err) => {
            emit_resolve_error_issue(
                error_mode,
                &origin_path,
                reference_type,
                request,
                resolve_options,
                err,
                source,
            )
            .await?;
            ResolveResult::unresolvable().cell()
        }
    })
}

async fn handle_item_issues(
    items: impl Iterator<Item = ResolvedVc<Box<dyn Issue>>>,
    origin_path: &FileSystemPath,
    source: Option<IssueSource>,
) -> Result<()> {
    let mut items = items.peekable();
    if items.peek().is_some() {
        for item in items {
            let trait_ref = item.into_trait_ref().await?;
            ResolvingIssueWithLocation {
                inner: item,
                severity: trait_ref.severity(),
                stage: trait_ref.stage(),
                documentation_link: trait_ref.documentation_link(),
                file_path: origin_path.clone(),
                source,
            }
            .resolved_cell()
            .emit();
        }
    }
    Ok(())
}

async fn emit_resolve_error_issue(
    error_mode: ResolveErrorMode,
    origin_path: &FileSystemPath,
    reference_type: ReferenceType,
    request: Vc<Request>,
    resolve_options: Vc<ResolveOptions>,
    err: anyhow::Error,
    source: Option<IssueSource>,
) -> Result<()> {
    if error_mode == ResolveErrorMode::Ignore {
        return Ok(());
    }
    let severity = if error_mode == ResolveErrorMode::Warn || resolve_options.await?.loose_errors {
        IssueSeverity::Warning
    } else {
        IssueSeverity::Error
    };
    ResolvingIssue {
        severity,
        file_path: origin_path.clone(),
        request_type: format!("{reference_type} request"),
        request: request.to_resolved().await?,
        resolve_options: resolve_options.to_resolved().await?,
        error_message: Some(format!("{}", PrettyPrintError(&err))),
        source,
        hint: resolve_hint(&reference_type, request).await?,
    }
    .resolved_cell()
    .emit();
    Ok(())
}

async fn emit_unresolvable_issue(
    error_mode: ResolveErrorMode,
    origin_path: &FileSystemPath,
    reference_type: ReferenceType,
    request: Vc<Request>,
    resolve_options: Vc<ResolveOptions>,
    source: Option<IssueSource>,
) -> Result<()> {
    if error_mode == ResolveErrorMode::Ignore {
        return Ok(());
    }
    let severity = if error_mode == ResolveErrorMode::Warn || resolve_options.await?.loose_errors {
        IssueSeverity::Warning
    } else {
        IssueSeverity::Error
    };
    ResolvingIssue {
        severity,
        file_path: origin_path.clone(),
        request_type: format!("{reference_type} request"),
        request: request.to_resolved().await?,
        resolve_options: resolve_options.to_resolved().await?,
        error_message: None,
        source,
        hint: resolve_hint(&reference_type, request).await?,
    }
    .resolved_cell()
    .emit();
    Ok(())
}

/// Suggests a fix for a request that failed because part of it is only known at runtime. Only
/// covers requests that accept a `turbopackIgnore` comment.
async fn resolve_hint(
    reference_type: &ReferenceType,
    request: Vc<Request>,
) -> Result<Option<RcStr>> {
    let example = match reference_type {
        ReferenceType::Url(UrlReferenceSubType::EcmaScriptNewUrl) => {
            "new URL(/* turbopackIgnore: true */ url, import.meta.url)"
        }
        ReferenceType::EcmaScriptModules(
            EcmaScriptModulesReferenceSubType::DynamicImport
            | EcmaScriptModulesReferenceSubType::LazyDynamicImport,
        ) => "import(/* turbopackIgnore: true */ path)",
        ReferenceType::CommonJs(_) => "require(/* turbopackIgnore: true */ path)",
        _ => return Ok(None),
    };
    let pattern = request.request_pattern().await?;
    if !pattern.has_dynamic_parts() {
        return Ok(None);
    }
    // The request failed as a whole, so none of its static alternatives resolved. They are
    // usually values the analyzer couldn't rule out, e.g. `'undefined'` for an unset option.
    let unresolved = match pattern.filter_static() {
        Some(Pattern::Alternatives(list)) => list
            .iter()
            .map(|p| p.describe_as_string())
            .collect::<Vec<_>>()
            .join(", "),
        Some(p) => p.describe_as_string(),
        None => return Ok(None),
    };
    Ok(Some(
        format!(
            "Turbopack couldn't resolve {unresolved}, which this request may evaluate to. If the \
             request is only known at runtime, opt out of bundling with `{example}`."
        )
        .into(),
    ))
}

pub async fn resolve_error_severity(resolve_options: Vc<ResolveOptions>) -> Result<IssueSeverity> {
    Ok(if resolve_options.await?.loose_errors {
        IssueSeverity::Warning
    } else {
        IssueSeverity::Error
    })
}

/// Delegates to the inner issue but overrides the file path and source information.
#[turbo_tasks::value(shared)]
pub struct ResolvingIssueWithLocation {
    pub inner: ResolvedVc<Box<dyn Issue>>,
    pub severity: IssueSeverity,
    pub stage: IssueStage,
    pub documentation_link: RcStr,
    pub file_path: FileSystemPath,
    pub source: Option<IssueSource>,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for ResolvingIssueWithLocation {
    fn severity(&self) -> IssueSeverity {
        self.severity
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.file_path.clone())
    }

    fn stage(&self) -> IssueStage {
        self.stage.clone()
    }

    async fn title(&self) -> Result<StyledString> {
        self.inner.into_trait_ref().await?.title().await
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        self.inner.into_trait_ref().await?.description().await
    }

    async fn detail(&self) -> Result<Option<StyledString>> {
        self.inner.into_trait_ref().await?.detail().await
    }

    fn documentation_link(&self) -> RcStr {
        self.documentation_link.clone()
    }

    fn source(&self) -> Option<IssueSource> {
        self.source
    }
}
