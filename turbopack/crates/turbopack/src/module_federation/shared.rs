use anyhow::{Result, bail};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{FileContent, FileSystemEntryType, FileSystemPath};
use turbopack_core::{
    asset::AssetContent,
    resolve::{
        ResolveResult,
        options::{
            ImportMap, ImportMapResult, ImportMapping, ImportMappingReplacement,
            ReplacedImportMapping, ResolveOptions,
        },
        parse::Request,
        pattern::Pattern,
    },
    virtual_source::VirtualSource,
};
use turbopack_ecmascript::utils::StringifyJs;

use crate::module_federation::{
    config::{ModuleFederationConfig, ModuleFederationShared, shared_dependency_range},
    provider::{infer_provider_version, resolve_provider_import, resolved_provider_version},
    remote::encode_segment,
    runtime::FEDERATION_RUNTIME_REQUEST,
};

fn shared_module_path(project_path: &FileSystemPath, request: &str) -> Result<FileSystemPath> {
    // Preserve project-relative fallback resolution while keeping requests distinct.
    project_path.join(&format!(
        ".turbopack-module-federation-shared-{}.js",
        encode_segment(request)
    ))
}

fn shared_package_name(shared: &ModuleFederationShared) -> Option<RcStr> {
    shared.package_name.clone().or_else(|| {
        let request = shared.request.as_str();
        if request.starts_with('.') || request.starts_with('/') {
            None
        } else if request.starts_with('@') {
            request
                .split_once('/')
                .map(|(scope, name)| format!("{scope}/{name}").into())
        } else {
            request.split('/').next().map(Into::into)
        }
    })
}

pub(crate) struct SharedProvider {
    pub(crate) version: RcStr,
    pub(crate) resolved: ResolvedVc<ResolveResult>,
}

pub(crate) async fn resolve_shared_provider(
    project_path: &FileSystemPath,
    shared: &ModuleFederationShared,
    options: ResolvedVc<ResolveOptions>,
) -> Result<Option<SharedProvider>> {
    let Some(import) = &shared.import else {
        return Ok(None);
    };
    if shared.request.ends_with('/') {
        return Ok(None);
    }

    // Resolve once before installing the consumer aliases, then use that same
    // result both to infer a version and to compile the provider's factory.
    let resolved = resolve_provider_import(project_path, import.clone(), options).await?;
    let version = if let Some(version) = &shared.version {
        version.clone()
    } else if let Some(package_name) = &shared.package_name {
        infer_provider_version(project_path, package_name.clone(), options).await?
    } else if matches!(
        &*Request::parse_string(import.clone()).await?,
        Request::Module { .. }
    ) {
        let result = resolved.await?;
        resolved_provider_version(project_path, &result).await?
    } else {
        rcstr!("0")
    };
    Ok(Some(SharedProvider { version, resolved }))
}

/// The manifest advertises exactly what the container registers.
pub async fn shared_provider_version(
    project_path: &FileSystemPath,
    shared: &ModuleFederationShared,
    options: ResolvedVc<ResolveOptions>,
) -> Result<Option<RcStr>> {
    Ok(resolve_shared_provider(project_path, shared, options)
        .await?
        .map(|provider| provider.version))
}

async fn shared_fallback_location(
    project_path: &FileSystemPath,
    request: &str,
) -> Result<(FileSystemPath, RcStr)> {
    if request.starts_with('.') || request.starts_with('/') {
        return Ok((project_path.clone(), request.into()));
    }

    let parts = request.split('/').collect::<Vec<_>>();
    let package_segments = if request.starts_with('@') { 2 } else { 1 };
    if parts.len() < package_segments {
        bail!("Invalid shared fallback request '{request}'");
    }
    let package_name = parts[..package_segments].join("/");
    let subpath = parts[package_segments..].join("/");
    let mut current = project_path.clone();
    let node_modules_path = loop {
        let node_modules = current.join("node_modules")?;
        let candidate = node_modules.join(&package_name)?;
        if let Ok(real_path) = candidate.realpath().await?
            && *real_path.get_type().await? == FileSystemEntryType::Directory
        {
            break node_modules;
        }
        let parent = current.parent();
        if parent == current {
            bail!("Unable to resolve shared fallback '{request}'");
        }
        current = parent;
    };
    let request = if subpath.is_empty() {
        format!("./{package_name}").into()
    } else {
        format!("./{package_name}/{subpath}").into()
    };
    Ok((node_modules_path, request))
}

pub(crate) async fn resolved_fallback_request(
    project_path: &FileSystemPath,
    request: &str,
) -> Result<RcStr> {
    let (source_dir, request) = shared_fallback_location(project_path, request).await?;
    let target = source_dir.join(&request)?;
    let relative = project_path.get_relative_path_to(&target).ok_or_else(|| {
        anyhow::anyhow!("Shared fallback '{request}' is on a different file system")
    })?;
    Ok(if relative.starts_with('.') {
        relative
    } else {
        format!("./{relative}").into()
    })
}

/// Exposed modules consume shared dependencies through their host's share scope, even when
/// a provider is eager. Ordinary client modules retain the eager local fallback behavior.
pub fn apply_shared_import_map(
    import_map: &mut ImportMap,
    project_path: FileSystemPath,
    config: &ModuleFederationConfig,
    exposed: bool,
) {
    for shared in &config.shared {
        let replacer = ModuleFederationSharedReplacer {
            project_path: project_path.clone(),
            shared: shared.clone(),
            consume_from_share_scope: exposed,
        }
        .resolved_cell();
        let mapping = ImportMapping::Dynamic(ResolvedVc::upcast(replacer)).resolved_cell();
        if shared.request.ends_with('/') {
            import_map.insert_wildcard_alias(shared.request.clone(), mapping);
        } else {
            import_map.insert_exact_alias(shared.request.clone(), mapping);
        }
    }
}

#[turbo_tasks::value]
#[derive(Clone)]
struct ModuleFederationSharedReplacer {
    project_path: FileSystemPath,
    shared: ModuleFederationShared,
    consume_from_share_scope: bool,
}

#[turbo_tasks::value_impl]
impl ImportMappingReplacement for ModuleFederationSharedReplacer {
    #[turbo_tasks::function]
    fn replace(self: ResolvedVc<Self>, _capture: Vc<Pattern>) -> Vc<ReplacedImportMapping> {
        ReplacedImportMapping::Dynamic(ResolvedVc::upcast(self)).cell()
    }

    #[turbo_tasks::function]
    async fn result(
        self: Vc<Self>,
        _lookup_path: FileSystemPath,
        request: Vc<Request>,
    ) -> Result<Vc<ImportMapResult>> {
        let this = self.await?;
        let Some(request) = request.await?.request() else {
            return Ok(ImportMapResult::NoEntry.cell());
        };
        let suffix = if this.shared.request.ends_with('/') {
            let Some(suffix) = request.strip_prefix(this.shared.request.as_str()) else {
                return Ok(ImportMapResult::NoEntry.cell());
            };
            suffix
        } else if request == this.shared.request {
            ""
        } else {
            return Ok(ImportMapResult::NoEntry.cell());
        };
        let effective_key: RcStr = format!("{}{suffix}", this.shared.share_key).into();
        let effective_import = this
            .shared
            .import
            .as_ref()
            .map(|import| format!("{import}{suffix}"));

        if this.shared.eager
            && !this.consume_from_share_scope
            && let Some(import) = &effective_import
        {
            // Use the provider itself in the host instead of `export *`, which drops
            // default exports (including the default import from CommonJS React).
            let fallback_request = resolved_fallback_request(&this.project_path, import).await?;
            let fallback = Request::parse_string(fallback_request)
                .to_resolved()
                .await?;
            return Ok(ImportMapResult::Alias(fallback, Some(this.project_path.clone())).cell());
        }

        let inferred_required_version =
            if this.shared.required_version.is_none() && !this.shared.required_version_disabled {
                let package_name = shared_package_name(&this.shared);
                if let Some(package_name) = package_name {
                    let package_json_path = this.project_path.join("package.json")?;
                    if let FileContent::Content(file) = &*package_json_path.read().await? {
                        let package_json: serde_json::Value = serde_json::from_reader(file.read())?;
                        [
                            "optionalDependencies",
                            "dependencies",
                            "peerDependencies",
                            "devDependencies",
                        ]
                        .into_iter()
                        .find_map(|field| {
                            package_json
                                .get(field)
                                .and_then(|dependencies| dependencies.get(package_name.as_str()))
                                .and_then(serde_json::Value::as_str)
                        })
                        // Only publish registry version ranges, never arbitrary package specifiers.
                        .and_then(shared_dependency_range)
                        .map(RcStr::from)
                    } else {
                        None
                    }
                } else {
                    None
                }
            } else {
                None
            };
        let required_version = this
            .shared
            .required_version
            .as_ref()
            .or(inferred_required_version.as_ref());
        let fallback_request = if let Some(import) = &effective_import {
            Some(resolved_fallback_request(&this.project_path, import).await?)
        } else {
            None
        };
        let (runtime_import, load_share) =
            if fallback_request.is_some() && !this.shared.strict_version {
                (
                    "loadShareWithManifestFallback",
                    "loadShareWithManifestFallback",
                )
            } else {
                ("instance", "instance.loadShare")
            };
        let fallback = match fallback_request {
            Some(request) => format!("sharedModule = await import({});", StringifyJs(&request)),
            None => format!(
                "throw new Error(`No satisfying shared module for ${{{}}}`);",
                StringifyJs(&effective_key)
            ),
        };
        let code = format!(
            r#"
if (typeof window === 'undefined' && typeof importScripts === 'undefined') {{
  throw new Error('Shared Module Federation consumption is only supported in browser client code');
}}
const {{ {runtime_import} }} = await import({runtime_request});
let factory;
try {{
  factory = await {load_share}({key}, {{
    customShareInfo: {{
      scope: [{scope}],
      shareConfig: {{requiredVersion: {required_version}, singleton: {singleton}, strictVersion: {strict_version}}}
    }}
  }});
}} catch (cause) {{
  // The runtime returns false for a missing provider. A rejection may instead
  // come from the selected provider's getter; never substitute a fallback for it.
  if (!{strict_version}) throw cause;
  throw new Error(`No satisfying shared module for ${{{key}}}: ${{cause?.message || cause}}`, {{ cause }});
}}
let sharedModule;
if (factory) {{
  sharedModule = __turbopack_federation_namespace__(factory());
}} else {{
  {fallback}
}}
// CommonJS providers export the entire module as their default. Keep this source free of
// static export declarations so Turbopack treats its runtime namespace as dynamic.
const sharedDefault = Object.prototype.hasOwnProperty.call(sharedModule, 'default')
  ? sharedModule.default : sharedModule;
__turbopack_export_namespace__({{ ...sharedModule, default: sharedDefault }});
"#,
            runtime_request = StringifyJs(FEDERATION_RUNTIME_REQUEST),
            key = StringifyJs(&effective_key),
            scope = StringifyJs(&this.shared.share_scope),
            // The enhanced runtime uses false, not null, for an unconstrained share.
            required_version = required_version
                .map(|range| StringifyJs(range).to_string())
                .unwrap_or_else(|| "false".to_string()),
            singleton = this.shared.singleton,
            strict_version = this.shared.strict_version,
        );
        let source = VirtualSource::new(
            shared_module_path(&this.project_path, &request)?,
            AssetContent::file(FileContent::Content(code.into()).cell()),
        )
        .to_resolved()
        .await?;
        Ok(ImportMapResult::Result(
            ResolveResult::source(ResolvedVc::upcast(source)).resolved_cell(),
        )
        .cell())
    }
}

#[cfg(test)]
mod tests {
    use crate::module_federation::config::shared_dependency_range;

    #[test]
    fn infers_only_version_ranges_from_dependency_specifiers() {
        for range in [
            "1.2.3",
            "^1.2.3",
            "~ 1.2",
            "v1.2.3",
            "1.x",
            "*",
            ">=1.2.3 <2 || 3.x",
            "1.2.3 - 2.4",
            "^1.2.3-beta.1",
        ] {
            assert_eq!(shared_dependency_range(range), Some(range));
        }
        for specifier in [
            "",
            "latest",
            "workspace:^",
            "file:../shared",
            "npm:some-package@^1.0.0",
            "git+https://example.invalid/repository.git#build-only",
            "https://example.invalid/build-only.tgz",
            "^1.0.0 || https://example.invalid/build-only.tgz",
            "1.0.0 ||",
        ] {
            assert_eq!(shared_dependency_range(specifier), None);
        }
    }
}
