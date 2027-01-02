use anyhow::Result;
use turbo_rcstr::rcstr;
use turbo_tasks::{TraitRef, Vc};
use turbopack_core::{
    context::AssetContext,
    issue::IssueSource,
    reference_type::{CommonJsReferenceSubType, EcmaScriptModulesReferenceSubType, ReferenceType},
    resolve::{
        ModuleResolveResult, ResolveErrorMode, ResolveResult,
        error::{handle_resolve_result, handle_resolve_source_error},
        is_missing_optional_peer_package,
        options::{
            ConditionValue, ResolutionConditions, ResolveInPackage, ResolveIntoPackage,
            ResolveOptions,
        },
        origin::ResolveOrigin,
        parse::Request,
        resolve,
    },
};
/// Retrieves the [ResolutionConditions] of the "into" and "in" package resolution options, so that
/// they can be manipulated together.
///
/// - "into" allows a package to control how it can be imported
/// - "in" controls how this package imports others
pub fn get_condition_maps(
    options: &mut ResolveOptions,
) -> impl Iterator<Item = &mut ResolutionConditions> {
    options
        .into_package
        .iter_mut()
        .filter_map(|item| {
            if let ResolveIntoPackage::ExportsField { conditions, .. } = item {
                Some(conditions)
            } else {
                None
            }
        })
        .chain(options.in_package.iter_mut().filter_map(|item| {
            if let ResolveInPackage::ImportsField { conditions, .. } = item {
                Some(conditions)
            } else {
                None
            }
        }))
}

pub fn apply_esm_specific_options(
    options: Vc<ResolveOptions>,
    reference_type: &ReferenceType,
) -> Vc<ResolveOptions> {
    let clear_extensions = matches!(
        reference_type,
        ReferenceType::EcmaScriptModules(EcmaScriptModulesReferenceSubType::ImportWithType(_))
    );

    apply_esm_specific_options_internal(options, clear_extensions)
}

#[turbo_tasks::function]
async fn apply_esm_specific_options_internal(
    options: Vc<ResolveOptions>,
    clear_extensions: bool,
) -> Result<Vc<ResolveOptions>> {
    let mut options: ResolveOptions = options.owned().await?;
    // TODO set fully_specified when in strict ESM mode
    // options.fully_specified = true;
    for conditions in get_condition_maps(&mut options) {
        conditions.insert(rcstr!("import"), ConditionValue::Set);
        conditions.insert(rcstr!("require"), ConditionValue::Unset);
        // Don't set "module-sync" to ConditionValue::Set here. When tracing, the Node.js runtime
        // version might not support it yet, so we still want the "import"/"require"/"default"
        // result anyway.
    }

    if clear_extensions {
        options.extensions.clear();
    }

    options.parse_data_uris = true;

    Ok(options.cell())
}

#[turbo_tasks::function]
pub async fn apply_cjs_specific_options(options: Vc<ResolveOptions>) -> Result<Vc<ResolveOptions>> {
    let mut options: ResolveOptions = options.owned().await?;
    for conditions in get_condition_maps(&mut options) {
        conditions.insert(rcstr!("import"), ConditionValue::Unset);
        conditions.insert(rcstr!("require"), ConditionValue::Set);
        // Don't set "module-sync" to ConditionValue::Set here. When tracing, the Node.js runtime
        // version might not support it yet, so we still want the "import"/"require"/"default"
        // result anyway.
    }
    Ok(options.cell())
}

pub async fn esm_resolve(
    origin: Vc<Box<dyn ResolveOrigin>>,
    request: Vc<Request>,
    ty: EcmaScriptModulesReferenceSubType,
    error_mode: ResolveErrorMode,
    issue_source: Option<IssueSource>,
) -> Result<Vc<ModuleResolveResult>> {
    let ty = ReferenceType::EcmaScriptModules(ty);
    let origin_ref = origin.into_trait_ref().await?;
    let options = *apply_esm_specific_options(origin_ref.resolve_options(), &ty)
        .to_resolved()
        .await?;
    specific_resolve(
        origin_ref,
        request,
        options,
        ty,
        error_mode,
        issue_source,
        false,
    )
    .await
}

#[turbo_tasks::function]
pub async fn cjs_resolve(
    origin: Vc<Box<dyn ResolveOrigin>>,
    request: Vc<Request>,
    ty: CommonJsReferenceSubType,
    issue_source: Option<IssueSource>,
    error_mode: ResolveErrorMode,
) -> Result<Vc<ModuleResolveResult>> {
    let ty = ReferenceType::CommonJs(ty);
    let origin_ref = origin.into_trait_ref().await?;
    let options = *apply_cjs_specific_options(origin_ref.resolve_options())
        .to_resolved()
        .await?;
    specific_resolve(
        origin_ref,
        request,
        options,
        ty,
        error_mode,
        issue_source,
        false,
    )
    .await
}

/// Resolve a CommonJS `require` call, rather than another CommonJS reference such as
/// `require.resolve` or a dependency found by file tracing. Missing optional peers do not
/// produce a build diagnostic for ordinary `require` calls, regardless of the target.
#[turbo_tasks::function]
pub async fn cjs_require_resolve(
    origin: Vc<Box<dyn ResolveOrigin>>,
    request: Vc<Request>,
    issue_source: IssueSource,
    error_mode: ResolveErrorMode,
) -> Result<Vc<ModuleResolveResult>> {
    let origin_ref = origin.into_trait_ref().await?;
    let options = apply_cjs_specific_options(origin_ref.resolve_options());
    specific_resolve(
        origin_ref,
        request,
        options,
        ReferenceType::CommonJs(CommonJsReferenceSubType::Undefined),
        error_mode,
        Some(issue_source),
        true,
    )
    .await
}

#[turbo_tasks::function]
pub async fn cjs_resolve_source(
    origin: Vc<Box<dyn ResolveOrigin>>,
    request: Vc<Request>,
    ty: CommonJsReferenceSubType,
    issue_source: Option<IssueSource>,
    error_mode: ResolveErrorMode,
) -> Result<Vc<ResolveResult>> {
    let ty = ReferenceType::CommonJs(ty);
    let origin_ref = origin.into_trait_ref().await?;
    let options = *apply_cjs_specific_options(origin_ref.resolve_options())
        .to_resolved()
        .await?;
    let origin_path = origin_ref.origin_path();
    // Not `?`: a failed resolve is reported by `handle_resolve_source_error` below.
    let result = resolve(origin_path.parent(), ty.clone(), request, options).await;

    handle_resolve_source_error(
        result,
        ty,
        origin_path,
        request,
        options,
        error_mode,
        issue_source,
    )
    .await
}

async fn specific_resolve(
    origin: TraitRef<Box<dyn ResolveOrigin>>,
    request: Vc<Request>,
    options: Vc<ResolveOptions>,
    reference_type: ReferenceType,
    error_mode: ResolveErrorMode,
    issue_source: Option<IssueSource>,
    is_cjs_require: bool,
) -> Result<Vc<ModuleResolveResult>> {
    let result = origin
        .asset_context()
        .resolve_asset(
            origin.origin_path(),
            request,
            options,
            reference_type.clone(),
        )
        .await;

    // Keep the unresolved result so code generation still throws MODULE_NOT_FOUND if called.
    let error_mode = if is_cjs_require
        && error_mode != ResolveErrorMode::Ignore
        && let Ok(result) = &result
        && let Ok(resolved) = result.await
        && resolved.is_unresolvable()
        && *is_missing_optional_peer_package(origin.origin_path(), request, options).await?
    {
        ResolveErrorMode::Ignore
    } else {
        error_mode
    };

    handle_resolve_result(
        result,
        reference_type,
        origin.origin_path(),
        request,
        options,
        error_mode,
        issue_source,
    )
    .await
}
