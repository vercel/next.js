use anyhow::{Result, bail};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::ResolvedVc;
use turbo_tasks_fs::{FileJsonContent, FileSystemPath};
use turbopack_core::{
    reference_type::{EcmaScriptModulesReferenceSubType, ReferenceType},
    resolve::{
        FindContextFileResult, ResolveResult, find_context_file, options::ResolveOptions,
        package_json, parse::Request, resolve,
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
    let request = Request::parse_string(import.clone());
    if !matches!(&*request.await?, Request::Module { .. }) {
        // Relative files are local providers, not individual versioned packages.
        return Ok(rcstr!("0"));
    }
    let result = resolve_provider_import(project_path, import, resolve_options).await?;
    let result = result.await?;
    resolved_provider_version(project_path, &result).await
}

pub async fn resolve_provider_import(
    project_path: &FileSystemPath,
    import: RcStr,
    resolve_options: ResolvedVc<ResolveOptions>,
) -> Result<ResolvedVc<ResolveResult>> {
    let reference_type =
        ReferenceType::EcmaScriptModules(EcmaScriptModulesReferenceSubType::DynamicImport);
    resolve(
        project_path.clone(),
        reference_type.clone(),
        Request::parse_string(import),
        apply_esm_specific_options(*resolve_options, &reference_type),
    )
    .await?
    .to_resolved()
    .await
}

pub async fn resolved_provider_version(
    project_path: &FileSystemPath,
    result: &ResolveResult,
) -> Result<RcStr> {
    let Some(source) = result.first_source() else {
        return Ok(rcstr!("0"));
    };
    let source_path = &source.ident().await?.path;
    let installed_package = installed_package_path(&source_path.path);
    let mut directory = source_path.parent();
    loop {
        let found = find_context_file(directory, package_json(), false).await?;
        let FindContextFileResult::Found(manifest_path, _) = &*found else {
            break;
        };
        let package = manifest_path.parent();
        if project_path.is_inside_or_equal_ref(&package)
            || installed_package.is_some_and(|root| {
                package.path.as_str() != root
                    && !package
                        .path
                        .strip_prefix(root)
                        .is_some_and(|tail| tail.starts_with('/'))
            })
        {
            // A local file or an unversioned dependency should not inherit a
            // version from the app, workspace root, or an enclosing dependency.
            break;
        }
        let manifest = manifest_path.read_json().await?;
        let manifest = match &*manifest {
            FileJsonContent::Content(manifest) => manifest,
            FileJsonContent::NotFound => break,
            FileJsonContent::Unparsable(error) => {
                bail!(
                    "Invalid federation provider manifest {}: {error}",
                    manifest_path.path
                );
            }
        };
        if let Some(version) = manifest.get("version").and_then(serde_json::Value::as_str) {
            return Ok(version.into());
        }
        if manifest
            .get("name")
            .and_then(serde_json::Value::as_str)
            .is_some()
            || installed_package == Some(package.path.as_str())
            || package.is_root()
        {
            break;
        }
        // Packages can mark just their ESM/CJS output directories with a
        // package.json. A metadata-only manifest is not a separate provider.
        directory = package.parent();
    }
    Ok(rcstr!("0"))
}

/// The nearest installed package boundary, including a possible npm scope.
fn installed_package_path(path: &str) -> Option<&str> {
    let relative = path
        .rsplit_once("/node_modules/")
        .map(|(_, package)| package)
        .or_else(|| path.strip_prefix("node_modules/"))?;
    let (package, rest) = relative.split_once('/')?;
    let length = if package.starts_with('@') {
        package.len() + 1 + rest.split_once('/')?.0.len()
    } else {
        package.len()
    };
    Some(&path[..path.len() - relative.len() + length])
}
