use anyhow::{Result, bail};
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbo_tasks_hash::hash_xxh3_hash128;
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
        resolve_package_export,
    },
    source::Source,
    virtual_source::VirtualSource,
};
use turbopack_ecmascript::utils::StringifyJs;

use crate::module_federation::{
    config::{ModuleFederationConfig, ModuleFederationRemote, RuntimeImplementation},
    runtime::{FEDERATION_RUNTIME_REQUEST, module_federation_runtime_source},
    shared::{apply_shared_import_map, resolve_shared_provider},
};

fn virtual_module_name(kind: &str, remote: &str, exposed: &str) -> String {
    // Hash the separate fields rather than flattening request separators into the path.
    let id = hash_xxh3_hash128((remote, exposed));
    format!(".turbopack-module-federation-{kind}-{id:032x}.js")
}

async fn module_federation_remote_init_source(
    project_path: FileSystemPath,
    remote: &ModuleFederationRemote,
    remote_index: usize,
    candidate_prefix: &str,
) -> Result<ResolvedVc<Box<dyn Source>>> {
    let candidates = remote
        .external
        .iter()
        .enumerate()
        .map(|(index, external)| {
            let name = if index == 0 {
                remote.request.to_string()
            } else {
                format!("{candidate_prefix}{remote_index}_{index}")
            };
            (name, &*external.global, &*external.url)
        })
        .collect::<Vec<_>>();
    let code = format!(
        r#"
const candidates = {candidates};
const manifestEntry = {manifest_entry};
const remoteName = {remote_name};
const shareScope = {share_scope};

async function getRuntime() {{
  if (typeof window === 'undefined' && typeof importScripts === 'undefined') {{
    const transport = manifestEntry ? 'Manifest' : 'External script';
    throw new Error(`${{transport}} loading is only supported in browser client code: ${{manifestEntry || candidates[0]?.[2]}}`);
  }}
  return import({runtime_request});
}}

export async function initializeAll() {{
  const {{ instance }} = await getRuntime();
  await Promise.all(instance.initializeSharing(shareScope));
  return {{ containers: [], failures: [] }};
}}

export async function get(request, fullRequest) {{
  let runtime;
  try {{
    runtime = await getRuntime();
  }} catch (error) {{
    throw new Error(`Failed to load federated module ${{fullRequest}}: ${{error?.message || error}}`);
  }}
  const failures = [];
  const expose = request === '.' ? '' : '/' + request.replace(/^\.\//, '');
  if (manifestEntry) {{
    try {{
      const namespace = await runtime.instance.loadRemote(remoteName + expose);
      if (namespace == null) throw new Error(`Remote ${{remoteName}} returned no module for ${{request}}`);
      return () => namespace;
    }} catch (error) {{
      throw new Error(`Failed to load federated module ${{fullRequest}} via manifest: ${{error?.message || error}}`);
    }}
  }}
  const earlierGlobals = new Set();
  for (let index = 0; index < candidates.length; index++) {{
    const [name, entryGlobalName, entry] = candidates[index];
    const sharesEarlierGlobal = earlierGlobals.has(entryGlobalName);
    earlierGlobals.add(entryGlobalName);
    try {{
      return await runtime.getScriptFactory(name, entry, entryGlobalName, shareScope, index !== 0, sharesEarlierGlobal, name + expose);
    }} catch (error) {{
      failures.push(error);
    }}
  }}
  const details = failures.map((failure) => failure?.message || String(failure)).join('; ');
  const error = new Error(`Failed to load federated module ${{fullRequest}}: ${{details}}`);
  error.cause = failures;
  throw error;
}}
"#,
        candidates = StringifyJs(&candidates),
        manifest_entry = StringifyJs(&remote.manifest),
        remote_name = StringifyJs(&remote.request),
        share_scope = StringifyJs(&remote.share_scope),
        runtime_request = StringifyJs(FEDERATION_RUNTIME_REQUEST),
    );
    Ok(ResolvedVc::upcast(
        VirtualSource::new(
            project_path.join(&virtual_module_name("init", &remote.request, ""))?,
            AssetContent::file(FileContent::Content(code.into()).cell()),
        )
        .to_resolved()
        .await?,
    ))
}

pub async fn apply_module_federation_import_map(
    import_map: &mut ImportMap,
    project_path: FileSystemPath,
    config: &ModuleFederationConfig,
    provider_resolve_options: ResolvedVc<ResolveOptions>,
) -> Result<()> {
    if !config.is_enabled() {
        return Ok(());
    }
    let mut providers = Vec::with_capacity(config.shared.len());
    for (index, shared) in config.shared.iter().enumerate() {
        let provider =
            resolve_shared_provider(&project_path, index, shared, provider_resolve_options).await?;
        if let Some(provider) = &provider {
            import_map.insert_exact_alias(
                provider.request.clone(),
                ImportMapping::Direct(provider.resolved).resolved_cell(),
            );
        }
        providers.push(provider);
    }
    let runtime_request = match config.runtime_implementation(&project_path).await? {
        RuntimeImplementation::Package(request) => request,
        RuntimeImplementation::Relative(package_path) => {
            let result = resolve_package_export(
                package_path,
                rcstr!("./runtime"),
                *provider_resolve_options,
            )
            .to_resolved()
            .await?;
            if result.await?.is_unresolvable() {
                let implementation = config.implementation.as_deref().unwrap_or_default();
                bail!(
                    "Module Federation implementation '{implementation}' could not resolve its \
                     ./runtime export"
                );
            }
            let request = rcstr!("__turbopack_module_federation_implementation__");
            import_map.insert_exact_alias(
                request.clone(),
                ImportMapping::Direct(result).resolved_cell(),
            );
            request
        }
    };
    let runtime_source = module_federation_runtime_source(
        project_path.clone(),
        config,
        &providers,
        &runtime_request,
    )
    .await?;
    import_map.insert_exact_alias(
        FEDERATION_RUNTIME_REQUEST,
        ImportMapping::Direct(ResolveResult::source(runtime_source).resolved_cell())
            .resolved_cell(),
    );
    let mut candidate_prefix = "__turbopack_remote_".to_string();
    while config
        .remotes
        .iter()
        .any(|remote| remote.request.starts_with(&candidate_prefix))
    {
        candidate_prefix.push('_');
    }
    for (index, remote) in config.remotes.iter().enumerate() {
        let init_request: RcStr =
            format!("__turbopack_module_federation_remote_init__/{index}").into();
        let init_source = module_federation_remote_init_source(
            project_path.clone(),
            remote,
            index,
            &candidate_prefix,
        )
        .await?;
        import_map.insert_exact_alias(
            init_request.clone(),
            ImportMapping::Direct(ResolveResult::source(init_source).resolved_cell())
                .resolved_cell(),
        );

        let replacer = ModuleFederationRemoteReplacer {
            project_path: project_path.clone(),
            remote: remote.clone(),
            init_request,
        }
        .resolved_cell();
        let mapping = ImportMapping::Dynamic(ResolvedVc::upcast(replacer)).resolved_cell();
        import_map.insert_exact_alias(remote.request.clone(), mapping);
        import_map.insert_wildcard_alias(RcStr::from(format!("{}/", remote.request)), mapping);
    }
    apply_shared_import_map(import_map, project_path, config, false);
    Ok(())
}

#[turbo_tasks::value]
#[derive(Clone)]
struct ModuleFederationRemoteReplacer {
    project_path: FileSystemPath,
    remote: ModuleFederationRemote,
    init_request: RcStr,
}

#[turbo_tasks::value_impl]
impl ImportMappingReplacement for ModuleFederationRemoteReplacer {
    #[turbo_tasks::function]
    fn replace(&self, _capture: Vc<Pattern>) -> Vc<ReplacedImportMapping> {
        ReplacedImportMapping::Dynamic(ResolvedVc::upcast(self.clone().resolved_cell())).cell()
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
        let exposed_request = if request == this.remote.request {
            ".".to_string()
        } else if let Some(remainder) = request.strip_prefix(&format!("{}/", this.remote.request)) {
            format!("./{remainder}")
        } else {
            return Ok(ImportMapResult::NoEntry.cell());
        };

        let code = format!(
            r#"
const {{ get }} = await import({init_request});
const factory = await get({exposed_request_json}, {full_request});
const federatedModule = {await_factory}factory();
__turbopack_export_namespace__(federatedModule);
"#,
            init_request = StringifyJs(&this.init_request),
            exposed_request_json = StringifyJs(&exposed_request),
            full_request = StringifyJs(&request),
            // Manifest lookup already executes the factory through the SDK.
            await_factory = if this.remote.manifest.is_some() {
                ""
            } else {
                "await "
            },
        );
        let virtual_name = virtual_module_name("remote", &this.remote.request, &exposed_request);
        let source = VirtualSource::new(
            this.project_path.join(&virtual_name)?,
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
    use super::virtual_module_name;

    #[test]
    fn distinguishes_remote_module_paths() {
        for (lhs, rhs) in [
            (("init", "a/b", ""), ("init", "a_b", "")),
            (
                ("remote", "catalog", "./a/b"),
                ("remote", "catalog", "./a_b"),
            ),
            (("remote", "a-b", "c"), ("remote", "a", "b-c")),
            (("init", "catalog", ""), ("remote", "catalog", "")),
        ] {
            assert_ne!(
                virtual_module_name(lhs.0, lhs.1, lhs.2),
                virtual_module_name(rhs.0, rhs.1, rhs.2)
            );
        }
    }
}
