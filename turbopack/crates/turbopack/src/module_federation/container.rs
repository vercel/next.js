use anyhow::Result;
use turbo_tasks::ResolvedVc;
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbopack_core::{
    asset::AssetContent, resolve::options::ResolveOptions, source::Source,
    virtual_source::VirtualSource,
};
use turbopack_ecmascript::utils::StringifyJs;

use crate::module_federation::{
    config::ModuleFederationConfig,
    remote::{provider_registrations, remote_init_namespace},
};

/// Creates the virtual entry module for a webpack-compatible global container.
pub async fn module_federation_container_source(
    project_path: FileSystemPath,
    config: &ModuleFederationConfig,
    provider_resolve_options: ResolvedVc<ResolveOptions>,
) -> Result<ResolvedVc<Box<dyn Source>>> {
    config.validate()?;
    let name = config
        .name
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("Module Federation container requires a name"))?;
    let mut module_entries = Vec::new();
    for expose in &config.exposes {
        let imports = expose
            .imports
            .iter()
            .map(|request| format!("import({})", StringifyJs(request)))
            .collect::<Vec<_>>()
            .join(", ");
        module_entries.push(format!(
            "{}: () => Promise.all([{}]).then((modules) => () => modules[modules.length - 1])",
            StringifyJs(&expose.request),
            imports
        ));
    }
    let namespace = remote_init_namespace(config);
    let registrations = provider_registrations(
        &project_path,
        &config.shared,
        name,
        &config.share_scope,
        &namespace,
        provider_resolve_options,
    )
    .await?;
    let needs_eager_helper = config.shared.iter().any(|shared| {
        shared.eager && shared.import.is_some() && shared.share_scope == config.share_scope
    });
    let eager_helper_import = if needs_eager_helper {
        format!(
            "import {{ requireEagerProvider }} from {};",
            StringifyJs(&namespace)
        )
    } else {
        String::new()
    };
    let source = format!(
        r#"
{eager_helper_import}
const moduleMap = {{
  {module_entries}
}};
let initializedScope;
function get(request) {{
  const loader = moduleMap[request];
  if (!loader) {{
    return Promise.reject(new Error(`Module ${{request}} does not exist in container ` + {name_json}));
  }}
  return loader();
}}
function init(scope, initScope) {{
  if (initializedScope) {{
    if (initializedScope !== scope) {{
      throw new Error("Container initialization failed because it has already been initialized with a different share scope");
    }}
    return;
  }}
  initializedScope = scope;
  {registrations}
}}
const container = {{ get, init }};
globalThis[{name_json}] = container;
export {{ get, init }};
"#,
        module_entries = module_entries.join(",\n  "),
        name_json = StringifyJs(name),
    );
    Ok(ResolvedVc::upcast(
        VirtualSource::new(
            project_path.join("__turbopack_module_federation_entry__.js")?,
            AssetContent::file(FileContent::Content(source.into()).cell()),
        )
        .to_resolved()
        .await?,
    ))
}
