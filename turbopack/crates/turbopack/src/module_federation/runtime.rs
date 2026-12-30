use std::collections::BTreeMap;

use anyhow::Result;
use turbo_rcstr::RcStr;
use turbo_tasks::ResolvedVc;
use turbo_tasks_fs::{FileContent, FileSystemPath};
use turbopack_core::{asset::AssetContent, source::Source, virtual_source::VirtualSource};
use turbopack_ecmascript::utils::StringifyJs;

use crate::module_federation::{
    config::ModuleFederationConfig, remote::provider_getter, shared::SharedProvider,
};

/// An import that is shared by the app bootstrap, federated imports and the container entry.
pub const FEDERATION_RUNTIME_REQUEST: &str = "__turbopack_module_federation_runtime__";

pub(crate) async fn module_federation_runtime_source(
    project_path: FileSystemPath,
    config: &ModuleFederationConfig,
    providers: &[Option<SharedProvider>],
    runtime_request: &str,
    helper_request: &str,
) -> Result<ResolvedVc<Box<dyn Source>>> {
    let name = config.host_name(&project_path).await?;
    let mut plugins = Vec::with_capacity(config.runtime_plugins.len());
    let mut plugin_imports = String::new();
    for (index, plugin) in config.runtime_plugins.iter().enumerate() {
        plugin_imports.push_str(&format!(
            "import runtimePlugin_{index} from {};\n",
            StringifyJs(&plugin.request),
        ));
        plugins.push(format!("runtimePlugin_{index}({})", plugin.params));
    }

    let mut remotes = Vec::new();
    for remote in &config.remotes {
        if let Some(manifest) = &remote.manifest {
            remotes.push(format!(
                "{{name:{},entry:{},shareScope:{}}}",
                StringifyJs(&remote.request),
                StringifyJs(manifest),
                StringifyJs(&remote.share_scope),
            ));
        } else if let Some(external) = remote.external.first() {
            remotes.push(format!(
                "{{name:{},entry:{},entryGlobalName:{},type:'var',shareScope:{}}}",
                StringifyJs(&remote.request),
                StringifyJs(&external.url),
                StringifyJs(&external.global),
                StringifyJs(&remote.share_scope),
            ));
        }
    }

    let mut providers_by_key = BTreeMap::<RcStr, Vec<String>>::new();
    let mut needs_eager_helper = false;
    for (index, (provider, resolved)) in config.shared.iter().zip(providers).enumerate() {
        let Some(resolved) = resolved else {
            continue;
        };
        needs_eager_helper |= provider.eager;
        let getter = provider_getter(provider, helper_request, index);
        // Keep eager providers eligible for synchronous selection without
        // evaluating their factories as part of runtime initialization.
        // Classic webpack also reads `eager` directly on the share entry.
        let eager = if provider.eager {
            ",eager:true,loaded:true"
        } else {
            ""
        };
        providers_by_key
            .entry(provider.share_key.clone())
            .or_default()
            .push(format!(
                "{{version:{},scope:[{}],shareConfig:{{requiredVersion:false,singleton:{},eager:\
                 {},strictVersion:{}}},get:{getter}{eager}}}",
                StringifyJs(&resolved.version),
                StringifyJs(&provider.share_scope),
                provider.singleton,
                provider.eager,
                provider.strict_version,
            ));
    }
    let shared = providers_by_key
        .into_iter()
        .map(|(key, providers)| format!("{}:[{}]", StringifyJs(&key), providers.join(",")))
        .collect::<Vec<_>>();

    let helper_import = if needs_eager_helper {
        format!(
            "import {{ requireEagerProvider }} from {};",
            StringifyJs(helper_request)
        )
    } else {
        String::new()
    };
    let share_strategy = match config.share_strategy {
        crate::module_federation::config::ModuleFederationShareStrategy::VersionFirst => {
            "version-first"
        }
        crate::module_federation::config::ModuleFederationShareStrategy::LoadedFirst => {
            "loaded-first"
        }
    };
    let code = format!(
        r#"
import {{ init }} from {runtime_request};
{plugin_imports}{helper_import}
const recoveredLoads = new WeakSet();
const remotes = [{remotes}];
const generatedScriptRemotes = new WeakSet(remotes.filter((remote) => 'entryGlobalName' in remote));

function getContainer(globalName) {{
  return Object.prototype.hasOwnProperty.call(globalThis, globalName) ? globalThis[globalName] : undefined;
}}

const generatedScriptPlugin = {{
  name: 'turbopack-generated-script',
  async loadEntry({{ origin, loaderHook, remoteInfo }}) {{
    if (typeof document === 'undefined' || remoteInfo.type !== 'var') return;

    // Leave the SDK in charge when a plugin customizes entry loading or script creation.
    // SDK 2.9 runs every loadEntry listener, even after one has supplied a container.
    const entryListeners = origin?.remoteHandler?.hooks?.lifecycle?.loadEntry?.listeners;
    const scriptListeners = loaderHook?.lifecycle?.createScript?.listeners;
    if (entryListeners?.size !== 2 || !entryListeners.has(workerPlugin.loadEntry) ||
        !entryListeners.has(generatedScriptPlugin.loadEntry) || scriptListeners?.size) return;

    const {{ name, entry, entryGlobalName }} = remoteInfo;
    const registered = origin.options.remotes.find((remote) => remote.name === name);
    if (!registered || !generatedScriptRemotes.has(registered) ||
        registered.entry !== entry || registered.entryGlobalName !== entryGlobalName) return;

    const existing = getContainer(entryGlobalName);
    if (existing) return existing;
    try {{
      await __turbopack_load_by_url__(entry, true);
    }} catch (cause) {{
      const detail = cause instanceof Error ? cause.message : String(cause);
      // Retain the SDK's loadEntryError recovery for a failed script load.
      throw new Error(`RUNTIME-008: ${{entry}}: ${{detail}}`, {{ cause }});
    }}
    const container = getContainer(entryGlobalName);
    if (!container) throw new Error(`Remote entry ${{entry}} did not install container ${{entryGlobalName}}`);
    return container;
  }},
  afterLoadRemote({{ options, recovered }}) {{
    if (recovered && options?.loadFactory === false) recoveredLoads.add(options);
  }}
}};
const workerPlugin = {{
  name: 'turbopack-worker-entry',
  async loadEntry({{ remoteInfo }}) {{
    if (typeof importScripts !== 'function') return;
    importScripts(remoteInfo.entry);
    return getContainer(remoteInfo.entryGlobalName);
  }}
}};
// SDK 2.9 calls beforeLoadShare after initializing remotes, but before selecting a provider.
// Track this boundary per call: a selected provider can fail to load a manifest of its own.
const initializingShares = new WeakSet();
const manifestSharePlugin = {{
  name: 'turbopack-manifest-share-fallback',
  beforeLoadShare(args) {{
    initializingShares.delete(args.loadContext);
    return args;
  }}
}};

export async function loadShareWithManifestFallback(key, options) {{
  const context = {{}};
  initializingShares.add(context);
  try {{
    return await instance.loadShare(key, {{ ...options, context }});
  }} catch (cause) {{
    // The SDK exposes RUNTIME-003 in the message, not as a separate error code.
    if (initializingShares.has(context) && typeof cause?.message === 'string' &&
        cause.message.split('\n', 1)[0].endsWith(' #RUNTIME-003')) return false;
    throw cause;
  }} finally {{
    initializingShares.delete(context);
  }}
}}

export const instance = init({{
  name: {name},
  remotes,
  shared: {{{shared}}},
  shareStrategy: {share_strategy},
  plugins: [workerPlugin, generatedScriptPlugin, manifestSharePlugin, {plugins}]
}});

// Only generated script imports use this path. The SDK may return either a factory or a
// recovered module value (which could itself be callable). The SDK returns the original
// options to afterLoadRemote, so concurrent requests do not share recovery state.
const scriptEntries = new Map();
export async function getScriptFactory(name, entry, entryGlobalName, shareScope, register, sharesEarlierGlobal, request) {{
  const url = new URL(entry, globalThis.location?.href).href;
  const currentContainer = getContainer(entryGlobalName);
  let state = scriptEntries.get(entryGlobalName);
  if (state && !state.pending && state.container !== currentContainer) state = undefined;
  if ((state && state.url !== url) || (!state && currentContainer && sharesEarlierGlobal)) {{
    throw new Error(`Cannot load remote entry ${{url}}: container global ${{entryGlobalName}} is already active for a different entry; use a distinct global name`);
  }}
  if (!state) {{
    state = {{ url, pending: 0, container: currentContainer }};
    scriptEntries.set(entryGlobalName, state);
  }}
  state.pending++;
  const options = {{ loadFactory: false }};
  try {{
    if (register) {{
      const remote = {{ name, entry, entryGlobalName, type: 'var', shareScope }};
      generatedScriptRemotes.add(remote);
      instance.registerRemotes([remote]);
    }}
    const loaded = await instance.loadRemote(request, options);
    if (loaded == null) throw new Error(`Remote ${{name}} returned no module for ${{request}}`);
    if (recoveredLoads.has(options)) return () => loaded;
    if (typeof loaded !== 'function') throw new Error(`Remote ${{name}} returned no factory for ${{request}}`);
    return loaded;
  }} finally {{
    state.container = getContainer(entryGlobalName);
    if (--state.pending === 0 && !state.container) scriptEntries.delete(entryGlobalName);
  }}
}}
"#,
        runtime_request = StringifyJs(runtime_request),
        plugin_imports = plugin_imports,
        name = StringifyJs(&name),
        remotes = remotes.join(",\n"),
        shared = shared.join(",\n"),
        share_strategy = StringifyJs(share_strategy),
        plugins = plugins.join(", "),
    );
    Ok(ResolvedVc::upcast(
        VirtualSource::new(
            project_path.join(".turbopack-module-federation-runtime.js")?,
            AssetContent::file(FileContent::Content(code.into()).cell()),
        )
        .to_resolved()
        .await?,
    ))
}
