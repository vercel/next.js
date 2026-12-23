use std::{collections::HashSet, fmt::Write};

use anyhow::{Result, bail};
use indoc::formatdoc;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbopack_core::{
    asset::AssetContent,
    ident::AssetIdent,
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

pub(super) fn encode_segment(name: &str) -> String {
    let mut segment = String::with_capacity(name.len());
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'@') {
            segment.push(char::from(byte));
        } else {
            // Escape the escape marker and all path separators.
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
    // Keep resolution rooted at the project even when the displayed name is hierarchical.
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

fn remote_init_namespace(config: &ModuleFederationConfig) -> String {
    // Do not take over exact or wildcard aliases configured by the app.
    let mut namespace = "__turbopack_module_federation_remote_init__".to_string();
    let first_segments = config
        .remotes
        .iter()
        .map(|remote| &remote.request)
        .chain(config.shared.iter().map(|shared| &shared.request))
        .map(|request| request.split('/').next().unwrap_or_default())
        .collect::<HashSet<_>>();
    while first_segments.contains(namespace.as_str()) {
        namespace.push('_');
    }
    namespace
}

fn encode_remote_name(request: &str) -> String {
    // Names containing slashes or punctuation must not introduce separators.
    const HEX: &[u8] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(request.len() * 2);
    for byte in request.bytes() {
        encoded.push(char::from(HEX[(byte >> 4) as usize]));
        encoded.push(char::from(HEX[(byte & 15) as usize]));
    }
    encoded
}

async fn module_federation_remote_init_source(
    project_path: &FileSystemPath,
    remote: &ModuleFederationRemote,
    encoded_name: &str,
    candidate_prefix: &str,
    helper_request: &str,
) -> Result<ResolvedVc<Box<dyn Source>>> {
    let candidates = remote
        .external
        .iter()
        .enumerate()
        .map(|(index, external)| {
            let name = if index == 0 {
                remote.request.to_string()
            } else {
                format!("{candidate_prefix}{encoded_name}_{index}")
            };
            (name, &*external.global, &*external.url)
        })
        .collect::<Vec<_>>();
    let code = formatdoc!(
        "
        import {{ createRemoteLoader }} from {helper_request};
        export const {{ get, initializeAll }} = createRemoteLoader({{
            candidates: {candidates},
            manifestEntry: {manifest_entry},
            remoteName: {remote_name},
            shareScope: {share_scope},
            loadRuntime: () => import({runtime_request}),
        }});
        ",
        helper_request = StringifyJs(helper_request),
        candidates = StringifyJs(&candidates),
        manifest_entry = StringifyJs(&remote.manifest),
        remote_name = StringifyJs(&remote.request),
        share_scope = StringifyJs(&remote.share_scope),
        runtime_request = StringifyJs(FEDERATION_RUNTIME_REQUEST),
    );
    federation_source(
        project_path,
        virtual_module_name("init", &remote.request, ""),
        code,
    )
    .await
}

pub enum ModuleFederationRuntimeImport {
    Package(RcStr),
    Resolved(ResolvedVc<ResolveResult>),
}

/// Select the runtime implementation before adding any federation mappings.
pub async fn resolve_module_federation_runtime(
    project_path: &FileSystemPath,
    config: &ModuleFederationConfig,
    resolve_options: ResolvedVc<ResolveOptions>,
) -> Result<ModuleFederationRuntimeImport> {
    Ok(match config.runtime_implementation(project_path).await? {
        RuntimeImplementation::Package(request) => ModuleFederationRuntimeImport::Package(request),
        RuntimeImplementation::Relative(package_path) => {
            let result =
                resolve_package_export(package_path, rcstr!("./runtime"), *resolve_options)
                    .to_resolved()
                    .await?;
            if result.await?.is_unresolvable() {
                let implementation = config.implementation.as_deref().unwrap_or_default();
                bail!(
                    "Module Federation implementation '{implementation}' could not resolve its \
                     ./runtime export"
                );
            }
            ModuleFederationRuntimeImport::Resolved(result)
        }
    })
}

pub async fn apply_module_federation_import_map(
    import_map: &mut ImportMap,
    project_path: FileSystemPath,
    config: &ModuleFederationConfig,
    provider_resolve_options: ResolvedVc<ResolveOptions>,
    runtime_import: ModuleFederationRuntimeImport,
) -> Result<()> {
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
    let runtime_request = match runtime_import {
        ModuleFederationRuntimeImport::Package(request) => request,
        ModuleFederationRuntimeImport::Resolved(result) => {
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
    let init_namespace = remote_init_namespace(config);
    if !config.remotes.is_empty() {
        let helper = federation_source(
            &project_path,
            ".turbopack-module-federation/remote-init-enhanced.js".to_owned(),
            include_str!("remote-init-enhanced.js").to_owned(),
        )
        .await?;
        import_map.insert_exact_alias(
            init_namespace.as_str(),
            ImportMapping::Direct(ResolveResult::source(helper).resolved_cell()).resolved_cell(),
        );
    }
    for remote in &config.remotes {
        let encoded_name = encode_remote_name(&remote.request);
        let init_request: RcStr =
            format!("{init_namespace}/{}", encode_segment(&remote.request)).into();
        let init_source = module_federation_remote_init_source(
            &project_path,
            remote,
            &encoded_name,
            &candidate_prefix,
            &init_namespace,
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

        // The manifest SDK already executed the remote factory and supplied its namespace.
        let namespace = if self.remote.manifest.is_some() {
            "factory()"
        } else {
            "__turbopack_federation_namespace__(await factory())"
        };
        let code = formatdoc!(
            "
            const {{ get }} = await import({init_request});
            const factory = await get({exposed_request}, {full_request});
            const value = {namespace};
            __turbopack_export_namespace__(value);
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
    use super::{encode_segment, remote_init_namespace, virtual_module_name};
    use crate::module_federation::UnnormalizedModuleFederationConfig;

    #[test]
    fn derives_internal_aliases_without_colliding_with_configured_requests() {
        let input: UnnormalizedModuleFederationConfig = serde_json::from_str(
            r#"{
            "remotes": ["catalog@/primary", {"catalog": "catalog@/backup"},
              {"__turbopack_module_federation_remote_init__/other": "other@/entry"}],
            "shared": ["__turbopack_module_federation_remote_init___/"]
        }"#,
        )
        .unwrap();
        let mut config = input.normalize().unwrap();
        let first = remote_init_namespace(&config);
        assert_eq!(first, "__turbopack_module_federation_remote_init____");
        assert_eq!(config.remotes[0].external.len(), 2);
        let alias = format!("{first}/{}", encode_segment(&config.remotes[0].request));
        config.remotes.reverse();
        let second = remote_init_namespace(&config);
        assert_eq!(
            alias,
            format!("{second}/{}", encode_segment(&config.remotes[1].request))
        );
        assert_ne!(encode_segment("a/b"), encode_segment("a%2fb"));
    }

    #[test]
    fn distinguishes_remote_module_paths() {
        assert_eq!(
            virtual_module_name("remote", "catalog", "./message"),
            ".turbopack-module-federation/remote/catalog/message.js"
        );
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
