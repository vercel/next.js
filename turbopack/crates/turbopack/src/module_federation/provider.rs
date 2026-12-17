use anyhow::Result;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::ResolvedVc;
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbopack_core::{
    reference_type::{EcmaScriptModulesReferenceSubType, ReferenceType},
    resolve::{
        FindContextFileResult, find_context_file, options::ResolveOptions, package_json,
        parse::Request, resolve,
    },
    source::Source,
};
use turbopack_resolve::ecmascript::apply_esm_specific_options;

/// Infer the version from the package that provides the resolved import, not the
/// package that happens to be installed under the original request name.
pub async fn infer_provider_version(
    project_path: &FileSystemPath,
    import: RcStr,
    resolve_options: ResolvedVc<ResolveOptions>,
) -> Result<RcStr> {
    let request = Request::parse_string(import);
    if !matches!(&*request.await?, Request::Module { .. }) {
        // Relative files are local providers, not individual versioned packages.
        return Ok(rcstr!("0"));
    }
    let reference_type =
        ReferenceType::EcmaScriptModules(EcmaScriptModulesReferenceSubType::DynamicImport);
    let result = resolve(
        project_path.clone(),
        reference_type.clone(),
        request,
        apply_esm_specific_options(*resolve_options, &reference_type),
    )
    .await?;
    let Some(source) = result.first_source() else {
        return Ok(rcstr!("0"));
    };
    let source_path = &source.ident().await?.path;
    let manifest_path = find_context_file(
        source_path.parent(),
        *package_json().to_resolved().await?,
        false,
    )
    .await?;
    let FindContextFileResult::Found(manifest_path, _) = &*manifest_path else {
        return Ok(rcstr!("0"));
    };
    if manifest_path.parent() == *project_path {
        // A package alias can also point to an unversioned file within the app.
        return Ok(rcstr!("0"));
    }
    let FileContent::Content(file) = &*manifest_path.read().await? else {
        return Ok(rcstr!("0"));
    };
    let manifest: serde_json::Value = serde_json::from_reader(file.read())?;
    Ok(manifest
        .get("version")
        .and_then(serde_json::Value::as_str)
        .map_or_else(|| rcstr!("0"), RcStr::from))
}
