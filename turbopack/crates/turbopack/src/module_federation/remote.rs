use anyhow::Result;
use turbo_rcstr::RcStr;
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
    },
    virtual_source::VirtualSource,
};
use turbopack_ecmascript::utils::StringifyJs;

use crate::module_federation::{
    config::{ModuleFederationConfig, ModuleFederationRemote, ModuleFederationShared},
    provider::infer_provider_version,
};

fn virtual_module_name(kind: &str, remote: &str, exposed: &str) -> String {
    // Hash the separate fields rather than flattening request separators into the path.
    let id = hash_xxh3_hash128((remote, exposed));
    format!(".turbopack-module-federation-{kind}-{id:032x}.js")
}

async fn provider_registrations(
    project_path: &FileSystemPath,
    shared: &[ModuleFederationShared],
    host_name: &str,
    share_scope: &str,
    resolve_options: ResolvedVc<ResolveOptions>,
) -> Result<String> {
    let mut registrations = Vec::new();
    for shared in shared
        .iter()
        .filter(|shared| shared.share_scope == share_scope)
    {
        let Some(import) = &shared.import else {
            continue;
        };
        let version = match &shared.version {
            Some(version) => version.clone(),
            None => infer_provider_version(project_path, import.clone(), resolve_options).await?,
        };
        registrations.push(format!(
            r#"
    const versions_{index} = scope[{key}] ||= Object.create(null);
    versions_{index}[{version}] ||= {{
      get: () => import({import}).then((module) => () => module),
      from: {host_name},
      eager: {eager}
    }};"#,
            index = registrations.len(),
            key = StringifyJs(&shared.share_key),
            version = StringifyJs(&version),
            import = StringifyJs(import),
            host_name = StringifyJs(host_name),
            eager = shared.eager,
        ));
    }
    Ok(registrations.join("\n"))
}

/// Adds configured remote scopes to a Turbopack import map.
pub fn apply_module_federation_import_map(
    import_map: &mut ImportMap,
    project_path: FileSystemPath,
    config: &ModuleFederationConfig,
    provider_resolve_options: ResolvedVc<ResolveOptions>,
) {
    let host_name = config.name.clone().unwrap_or_else(|| "host".into());
    for (index, remote) in config.remotes.iter().enumerate() {
        let init_request: RcStr =
            format!("__turbopack_module_federation_remote_init__/{index}").into();
        let init_replacer = ModuleFederationRemoteInitReplacer {
            project_path: project_path.clone(),
            remote: remote.clone(),
            shared: config.shared.clone(),
            host_name: host_name.clone(),
            init_request: init_request.clone(),
            provider_resolve_options,
        }
        .resolved_cell();
        import_map.insert_exact_alias(
            init_request.clone(),
            ImportMapping::Dynamic(ResolvedVc::upcast(init_replacer)).resolved_cell(),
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
}

#[turbo_tasks::value]
#[derive(Clone)]
struct ModuleFederationRemoteInitReplacer {
    project_path: FileSystemPath,
    remote: ModuleFederationRemote,
    shared: Vec<ModuleFederationShared>,
    host_name: RcStr,
    init_request: RcStr,
    provider_resolve_options: ResolvedVc<ResolveOptions>,
}

#[turbo_tasks::value]
#[derive(Clone)]
struct ModuleFederationRemoteReplacer {
    project_path: FileSystemPath,
    remote: ModuleFederationRemote,
    init_request: RcStr,
}

#[turbo_tasks::value_impl]
impl ImportMappingReplacement for ModuleFederationRemoteInitReplacer {
    #[turbo_tasks::function]
    fn replace(&self, _capture: Vc<Pattern>) -> Vc<ReplacedImportMapping> {
        ReplacedImportMapping::Dynamic(ResolvedVc::upcast(self.clone().resolved_cell())).cell()
    }

    #[turbo_tasks::function]
    async fn result(
        self: Vc<Self>,
        _lookup_path: FileSystemPath,
        _request: Vc<Request>,
    ) -> Result<Vc<ImportMapResult>> {
        let this = self.await?;
        let candidates = this
            .remote
            .external
            .iter()
            .map(|external| (&*external.global, &*external.url))
            .collect::<Vec<_>>();
        let registrations = provider_registrations(
            &this.project_path,
            &this.shared,
            &this.host_name,
            &this.remote.share_scope,
            this.provider_resolve_options,
        )
        .await?;
        let code = format!(
            r#"
const candidates = {candidates};
const remoteKey = {remote_key};
const federation = __turbopack_module_federation__;
const scope = federation.shareScopes[{share_scope}] ||= Object.create(null);
{registrations}

async function initializeCandidate(index) {{
  const [globalName, url] = candidates[index];
  const cacheKey = `${{remoteKey}}:${{index}}`;
  let promise = federation.remoteInitializations[cacheKey];
  if (!promise) {{
    promise = (async () => {{
      if (!Object.prototype.hasOwnProperty.call(globalThis, globalName)) {{
        await __turbopack_load_by_url__(url, true);
      }}
      if (!Object.prototype.hasOwnProperty.call(globalThis, globalName)) {{
        throw new Error(`Container global ${{globalName}} is missing after loading ${{url}}`);
      }}
      const container = globalThis[globalName];
      const initScope = federation.initScopes[{share_scope}] ||= [];
      await container.init(scope, initScope);
      return container;
    }})();
    federation.remoteInitializations[cacheKey] = promise;
    void promise.catch(() => {{
      if (federation.remoteInitializations[cacheKey] === promise) {{
        delete federation.remoteInitializations[cacheKey];
      }}
    }});
  }}
  return promise;
}}

export async function get(request, fullRequest) {{
  const failures = [];
  for (let index = 0; index < candidates.length; index++) {{
    try {{
      const container = await initializeCandidate(index);
      const initScope = federation.initScopes[{share_scope}] ||= [];
      const factory = await container.get(request, initScope);
      if (typeof factory !== "function") {{
        throw new Error(`Container ${{candidates[index][0]}} returned no factory for ${{request}}`);
      }}
      return factory;
    }} catch (error) {{
      failures.push(error);
    }}
  }}
  const details = failures.map((failure) => failure?.message || String(failure)).join("; ");
  const error = new Error(`Failed to load federated module ${{fullRequest}}: ${{details}}`);
  error.cause = failures;
  throw error;
}}
"#,
            candidates = StringifyJs(&candidates),
            remote_key = StringifyJs(&this.remote.request),
            share_scope = StringifyJs(&this.remote.share_scope),
        );
        let virtual_name = virtual_module_name("init", &this.remote.request, "");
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
const federatedModule = factory();
__turbopack_export_namespace__(federatedModule);
"#,
            init_request = StringifyJs(&this.init_request),
            exposed_request_json = StringifyJs(&exposed_request),
            full_request = StringifyJs(&request),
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
            (("remote", "ab", "./c-d"), ("remote", "ab-./c", "d")),
            (("init", "catalog", ""), ("remote", "catalog", "")),
        ] {
            assert_ne!(
                virtual_module_name(lhs.0, lhs.1, lhs.2),
                virtual_module_name(rhs.0, rhs.1, rhs.2),
            );
        }
    }
}
