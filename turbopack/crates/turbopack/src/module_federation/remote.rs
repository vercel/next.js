use std::{collections::HashSet, fmt::Write};

use anyhow::Result;
use indoc::formatdoc;
use turbo_rcstr::RcStr;
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbopack_core::{
    asset::AssetContent,
    ident::AssetIdent,
    issue::{IssueExt, IssueSeverity, resolve::ResolvingIssue},
    resolve::{
        ResolveResult,
        options::{
            ImportMap, ImportMapResult, ImportMapping, ImportMappingReplacement,
            ReplacedImportMapping, ResolveOptions,
        },
        parse::Request,
        pattern::Pattern,
    },
    source::Source,
    virtual_source::VirtualSource,
};
use turbopack_ecmascript::utils::StringifyJs;

use crate::module_federation::{
    config::{ModuleFederationConfig, ModuleFederationRemote, ModuleFederationShared},
    provider::{infer_provider_version, resolve_provider_import},
};

fn encode_segment(name: &str) -> String {
    let mut segment = String::with_capacity(name.len());
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'@') {
            segment.push(char::from(byte));
        } else {
            // In particular, escape the escape marker and all path separators.
            write!(segment, "%{byte:02x}").unwrap();
        }
    }
    segment
}

fn virtual_module_name(kind: &str, remote: &str, exposed: &str) -> String {
    let remote = encode_segment(remote);
    if exposed.is_empty() {
        format!(".turbopack-module-federation/{kind}/{remote}.js")
    } else {
        let exposed = if let Some(name) = exposed.strip_prefix("./") {
            encode_segment(name)
        } else {
            // The exact remote request does not have an exposed subpath.
            format!("~{}", encode_segment(exposed))
        };
        format!(".turbopack-module-federation/{kind}/{remote}/{exposed}.js")
    }
}

async fn federation_source(
    project_path: &FileSystemPath,
    name: String,
    code: String,
) -> Result<ResolvedVc<Box<dyn Source>>> {
    // Keep resolution rooted at the project, even though the displayed module
    // name is hierarchical. Provider requests can be project-relative.
    let ident = AssetIdent::from_path(project_path.join(".turbopack-module-federation.js")?)
        .with_modifier(name.into())
        .into_vc();
    let content = AssetContent::File(FileContent::Content(code.into()).resolved_cell());
    Ok(ResolvedVc::upcast(
        VirtualSource::new_with_ident(ident, content.cell())
            .to_resolved()
            .await?,
    ))
}

async fn provider_registrations(
    project_path: &FileSystemPath,
    shared: &[ModuleFederationShared],
    host_name: &str,
    share_scope: &str,
    init_namespace: &str,
    resolve_options: ResolvedVc<ResolveOptions>,
) -> Result<String> {
    let mut registrations = Vec::new();
    for (index, shared) in shared
        .iter()
        .enumerate()
        .filter(|(_, shared)| shared.share_scope == share_scope)
    {
        let Some(import) = &shared.import else {
            continue;
        };
        let version = match &shared.version {
            Some(version) => version.clone(),
            None => infer_provider_version(project_path, import.clone(), resolve_options).await?,
        };
        let key = StringifyJs(&shared.share_key);
        let getter = provider_getter(shared, init_namespace, index);
        registrations.push(formatdoc!(
            "(scope[{key}] ||= Object.create(null))[{version}] ||= {{
                get: {getter},
                from: {host_name},
                eager: {eager},
            }};",
            version = StringifyJs(&version),
            host_name = StringifyJs(host_name),
            eager = shared.eager,
        ));
    }
    Ok(registrations.join("\n"))
}

pub(super) fn remote_init_namespace(config: &ModuleFederationConfig) -> String {
    // Avoid taking over the exact or wildcard alias of a configured remote.
    let mut namespace = "__turbopack_module_federation_remote_init__".to_string();
    let first_segments = config
        .remotes
        .iter()
        .map(|remote| &remote.request)
        .chain(
            config
                .shared
                .iter()
                .filter_map(|shared| shared.import.as_ref()),
        )
        .map(|request| request.split('/').next().unwrap_or_default())
        .collect::<HashSet<_>>();
    while first_segments.contains(namespace.as_str()) {
        namespace.push('_');
    }
    namespace
}

fn remote_init_request(namespace: &str, request: &str) -> RcStr {
    format!("{namespace}/{}", encode_segment(request)).into()
}

fn provider_factory_request(namespace: &str, index: usize) -> RcStr {
    format!("{namespace}/provider/{index}").into()
}

pub(super) fn provider_getter(
    shared: &ModuleFederationShared,
    namespace: &str,
    index: usize,
) -> String {
    let request = provider_factory_request(namespace, index);
    let request = StringifyJs(&request);
    let key = StringifyJs(&shared.share_key);
    if shared.eager {
        format!("() => requireEagerProvider(require({request}), {key})")
    } else {
        format!("() => import({request}).then((wrapper) => wrapper.default)")
    }
}

/// Adds configured remote scopes and private provider factories to a Turbopack import map.
pub async fn apply_module_federation_import_map(
    import_map: &mut ImportMap,
    project_path: FileSystemPath,
    config: &ModuleFederationConfig,
    provider_resolve_options: ResolvedVc<ResolveOptions>,
) -> Result<()> {
    if config.remotes.is_empty() && (config.exposes.is_empty() || config.shared.is_empty()) {
        return Ok(());
    }
    let host_name = config.name.clone().unwrap_or_else(|| "host".into());
    let init_namespace = remote_init_namespace(config);
    let helper_source = federation_source(
        &project_path,
        ".turbopack-module-federation/remote-init.js".to_owned(),
        include_str!("remote-init.js").to_owned(),
    )
    .await?;
    import_map.insert_exact_alias(
        init_namespace.as_str(),
        ImportMapping::Direct(ResolveResult::source(helper_source).resolved_cell()).resolved_cell(),
    );
    for (index, shared) in config.shared.iter().enumerate() {
        let Some(import) = &shared.import else {
            continue;
        };
        let factory_request = provider_factory_request(&init_namespace, index);
        let target_request: RcStr = format!("{factory_request}/target").into();
        let target = ModuleFederationProviderTarget {
            project_path: project_path.clone(),
            import: import.clone(),
            provider_resolve_options,
        }
        .resolved_cell();
        import_map.insert_exact_alias(
            target_request.clone(),
            ImportMapping::Dynamic(ResolvedVc::upcast(target)).resolved_cell(),
        );
        // A static ESM dependency propagates async evaluation to the factory
        // module. Reading the same target through require gives unwrapped CJS
        // exports without altering normal interop or choosing require conditions.
        let source = federation_source(
            &project_path,
            format!(".turbopack-module-federation/provider/{index}.js"),
            formatdoc!(
                "
                import * as provider from {target_request};
                export default () => \
                 __turbopack_federation_shared_value__(require({target_request}), provider);
                ",
                target_request = StringifyJs(&target_request),
            ),
        )
        .await?;
        import_map.insert_exact_alias(
            factory_request,
            ImportMapping::Direct(ResolveResult::source(source).resolved_cell()).resolved_cell(),
        );
    }
    for remote in &config.remotes {
        let init_request = remote_init_request(&init_namespace, &remote.request);
        let init_replacer = ModuleFederationRemoteInitReplacer {
            project_path: project_path.clone(),
            remote: remote.clone(),
            shared: config.shared.clone(),
            host_name: host_name.clone(),
            helper_request: init_namespace.as_str().into(),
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
    Ok(())
}

#[turbo_tasks::value]
#[derive(Clone)]
struct ModuleFederationRemoteInitReplacer {
    project_path: FileSystemPath,
    remote: ModuleFederationRemote,
    shared: Vec<ModuleFederationShared>,
    host_name: RcStr,
    helper_request: RcStr,
    provider_resolve_options: ResolvedVc<ResolveOptions>,
}

#[turbo_tasks::value]
#[derive(Clone)]
struct ModuleFederationRemoteReplacer {
    project_path: FileSystemPath,
    remote: ModuleFederationRemote,
    init_request: RcStr,
}

#[turbo_tasks::value]
#[derive(Clone)]
struct ModuleFederationProviderTarget {
    project_path: FileSystemPath,
    import: RcStr,
    provider_resolve_options: ResolvedVc<ResolveOptions>,
}

#[turbo_tasks::value_impl]
impl ImportMappingReplacement for ModuleFederationProviderTarget {
    #[turbo_tasks::function]
    fn replace(self: ResolvedVc<Self>, _capture: Vc<Pattern>) -> Vc<ReplacedImportMapping> {
        ReplacedImportMapping::Dynamic(ResolvedVc::upcast(self)).cell()
    }

    #[turbo_tasks::function]
    async fn result(
        &self,
        _lookup_path: FileSystemPath,
        _request: Vc<Request>,
    ) -> Result<Vc<ImportMapResult>> {
        let result = resolve_provider_import(
            &self.project_path,
            self.import.clone(),
            self.provider_resolve_options,
        )
        .await?;
        if result.await?.is_unresolvable() {
            // The generated import and require refer to an internal alias. Add
            // the actual configured request to the resolver's diagnostics.
            ResolvingIssue {
                severity: IssueSeverity::Error,
                request_type: "Module Federation shared provider".to_owned(),
                request: Request::parse_string(self.import.clone())
                    .to_resolved()
                    .await?,
                file_path: self.project_path.join(".turbopack-module-federation.js")?,
                resolve_options: self.provider_resolve_options,
                error_message: Some(
                    "Could not resolve the configured Module Federation shared provider."
                        .to_owned(),
                ),
                source: None,
                hint: None,
            }
            .resolved_cell()
            .emit();
        }
        Ok(ImportMapResult::Result(result).cell())
    }
}

#[turbo_tasks::value_impl]
impl ImportMappingReplacement for ModuleFederationRemoteInitReplacer {
    #[turbo_tasks::function]
    fn replace(self: ResolvedVc<Self>, _capture: Vc<Pattern>) -> Vc<ReplacedImportMapping> {
        ReplacedImportMapping::Dynamic(ResolvedVc::upcast(self)).cell()
    }

    #[turbo_tasks::function]
    async fn result(
        &self,
        _lookup_path: FileSystemPath,
        _request: Vc<Request>,
    ) -> Result<Vc<ImportMapResult>> {
        let candidates = self
            .remote
            .external
            .iter()
            .map(|external| (&*external.global, &*external.url))
            .collect::<Vec<_>>();
        let registrations = provider_registrations(
            &self.project_path,
            &self.shared,
            &self.host_name,
            &self.remote.share_scope,
            &self.helper_request,
            self.provider_resolve_options,
        )
        .await?;
        let code = formatdoc!(
            "
            import {{ createRemoteGetter, requireEagerProvider }} from {helper_request};
            export const get = createRemoteGetter(
                __turbopack_module_federation__, {share_scope}, {remote_key}, {candidates},
                (url) => __turbopack_load_by_url__(url, true),
                (scope) => {{
                    {registrations}
                }},
            );
            ",
            helper_request = StringifyJs(&self.helper_request),
            share_scope = StringifyJs(&self.remote.share_scope),
            remote_key = StringifyJs(&self.remote.request),
            candidates = StringifyJs(&candidates),
        );
        let virtual_name = virtual_module_name("init", &self.remote.request, "");
        let source = federation_source(&self.project_path, virtual_name, code).await?;
        Ok(ImportMapResult::Result(ResolveResult::source(source).resolved_cell()).cell())
    }
}

#[turbo_tasks::value_impl]
impl ImportMappingReplacement for ModuleFederationRemoteReplacer {
    #[turbo_tasks::function]
    fn replace(self: ResolvedVc<Self>, _capture: Vc<Pattern>) -> Vc<ReplacedImportMapping> {
        ReplacedImportMapping::Dynamic(ResolvedVc::upcast(self)).cell()
    }

    #[turbo_tasks::function]
    async fn result(
        &self,
        _lookup_path: FileSystemPath,
        request: Vc<Request>,
    ) -> Result<Vc<ImportMapResult>> {
        let Some(request) = request.await?.request() else {
            return Ok(ImportMapResult::NoEntry.cell());
        };
        let exposed_request = if request == self.remote.request {
            ".".to_string()
        } else if let Some(remainder) = request.strip_prefix(&format!("{}/", self.remote.request)) {
            format!("./{remainder}")
        } else {
            return Ok(ImportMapResult::NoEntry.cell());
        };

        let code = formatdoc!(
            "
            const {{ get }} = await import({init_request});
            const factory = await get({exposed_request}, {full_request});
            const value = await factory();
            __turbopack_export_namespace__(__turbopack_module_federation__.toNamespace(value));
            ",
            init_request = StringifyJs(&self.init_request),
            exposed_request = StringifyJs(&exposed_request),
            full_request = StringifyJs(&request),
        );
        let virtual_name = virtual_module_name("remote", &self.remote.request, &exposed_request);
        let source = federation_source(&self.project_path, virtual_name, code).await?;
        Ok(ImportMapResult::Result(ResolveResult::source(source).resolved_cell()).cell())
    }
}

#[cfg(test)]
mod tests {
    use super::{remote_init_namespace, remote_init_request, virtual_module_name};
    use crate::module_federation::UnnormalizedModuleFederationConfig;

    #[test]
    fn distinguishes_remote_module_paths() {
        assert_eq!(
            virtual_module_name("remote", "catalog", "./message"),
            ".turbopack-module-federation/remote/catalog/message.js"
        );
        assert_eq!(
            virtual_module_name("init", "@scope/catalog", ""),
            ".turbopack-module-federation/init/@scope%2fcatalog.js"
        );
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

    #[test]
    fn derives_internal_aliases_without_colliding_with_remote_requests() {
        let input: UnnormalizedModuleFederationConfig = serde_json::from_str(
            r#"{
            "remotes": ["catalog@/primary", {"catalog": "catalog@/backup"},
              {"__turbopack_module_federation_remote_init__/other": "other@/entry"}]
        }"#,
        )
        .unwrap();
        let mut config = input.normalize().unwrap();
        let first = remote_init_namespace(&config);
        assert_eq!(first, "__turbopack_module_federation_remote_init___");
        assert_eq!(config.remotes[0].external.len(), 2);
        let alias = remote_init_request(&first, &config.remotes[0].request);
        config.remotes.reverse();
        let second = remote_init_namespace(&config);
        assert_eq!(
            alias,
            remote_init_request(&second, &config.remotes[1].request)
        );
        assert_ne!(
            remote_init_request(&first, "a/b"),
            remote_init_request(&first, "a%2Fb")
        );
    }
}
