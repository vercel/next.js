use anyhow::Result;
use async_trait::async_trait;
use indoc::formatdoc;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{
    FileContent, FileSystemEntryType, FileSystemPath,
    glob::{Glob, GlobOptions},
};
use turbopack_core::{
    asset::AssetContent,
    file_source::FileSource,
    issue::{Issue, IssueSeverity, IssueStage, StyledString},
    reference_type::ReferenceType,
    resolve::{
        ExternalTraced, ExternalType, ResolveResult, ResolveResultItem, ResolveResultOption,
        parse::Request,
        plugin::{AfterResolvePlugin, AfterResolvePluginCondition},
    },
    virtual_source::VirtualSource,
};

use crate::next_server::ServerContextType;

#[turbo_tasks::value(shared)]
pub struct InvalidImportModuleIssue {
    // TODO(PACK-4879): The filepath is incorrect and there should be a fine grained source
    // location pointing at the import/require
    pub file_path: FileSystemPath,
    pub messages: Vec<RcStr>,
    pub skip_context_message: bool,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for InvalidImportModuleIssue {
    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    fn stage(&self) -> IssueStage {
        IssueStage::Resolve
    }

    async fn title(&self) -> Result<StyledString> {
        Ok(StyledString::Text(rcstr!("Invalid import")))
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.file_path.clone())
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        let mut messages = self.messages.clone();
        if !self.skip_context_message {
            //[TODO]: how do we get the import trace?
            messages.push(
                format!(
                    "The error was caused by importing '{}'",
                    self.file_path.path
                )
                .into(),
            );
        }

        Ok(Some(StyledString::Line(
            messages
                .iter()
                .map(|v| StyledString::Text(format!("{v}\n").into()))
                .collect::<Vec<StyledString>>(),
        )))
    }
}

#[turbo_tasks::value]
pub(crate) struct NextExternalResolvePlugin {
    condition: ResolvedVc<AfterResolvePluginCondition>,
}

#[turbo_tasks::value_impl]
impl NextExternalResolvePlugin {
    #[turbo_tasks::function]
    pub async fn new() -> Result<Vc<Self>> {
        let condition = AfterResolvePluginCondition::new_with_glob(
            None,
            Glob::new(
                rcstr!("**/next/dist/**/*.{external,runtime.dev,runtime.prod}.js"),
                GlobOptions::default(),
            ),
        )
        .to_resolved()
        .await?;
        Ok(NextExternalResolvePlugin { condition }.cell())
    }
}

#[turbo_tasks::value_impl]
impl AfterResolvePlugin for NextExternalResolvePlugin {
    #[turbo_tasks::plain_function]
    fn after_resolve_condition(&self) -> Vc<AfterResolvePluginCondition> {
        *self.condition
    }

    #[turbo_tasks::function]
    async fn after_resolve(
        self: Vc<Self>,
        fs_path: FileSystemPath,
        _lookup_path: FileSystemPath,
        _reference_type: ReferenceType,
        _request: Vc<Request>,
    ) -> Result<Vc<ResolveResultOption>> {
        let path = fs_path.path.to_string();
        // Find the starting index of 'next/dist' and slice from that point. It should
        // always be found since the glob pattern above is specific enough.
        let starting_index = path.find("next/dist").unwrap();
        let specifier = &path[starting_index..];
        // Replace '/esm/' with '/' to match the CJS version of the file.
        let specifier: RcStr = specifier.replace("/esm/", "/").into();

        Ok(Vc::cell(Some(
            ResolveResult::primary(ResolveResultItem::External {
                name: specifier.clone(),
                ty: ExternalType::CommonJs,
                traced: ExternalTraced::Traced,
                target: None,
                package_folder: None,
            })
            .resolved_cell(),
        )))
    }
}

#[turbo_tasks::value]
pub(crate) struct NextNodeSharedRuntimeResolvePlugin {
    server_context_type: ServerContextType,
    condition: ResolvedVc<AfterResolvePluginCondition>,
}

#[turbo_tasks::value_impl]
impl NextNodeSharedRuntimeResolvePlugin {
    #[turbo_tasks::function]
    pub async fn new(server_context_type: ServerContextType) -> Result<Vc<Self>> {
        let condition = AfterResolvePluginCondition::new_with_glob(
            None,
            Glob::new(
                rcstr!("**/next/dist/**/*.shared-runtime.js"),
                GlobOptions::default(),
            ),
        )
        .to_resolved()
        .await?;
        Ok(NextNodeSharedRuntimeResolvePlugin {
            server_context_type,
            condition,
        }
        .cell())
    }
}

#[turbo_tasks::value_impl]
impl AfterResolvePlugin for NextNodeSharedRuntimeResolvePlugin {
    #[turbo_tasks::plain_function]
    fn after_resolve_condition(&self) -> Vc<AfterResolvePluginCondition> {
        *self.condition
    }

    #[turbo_tasks::function]
    async fn after_resolve(
        &self,
        fs_path: FileSystemPath,
        _lookup_path: FileSystemPath,
        _reference_type: ReferenceType,
        _request: Vc<Request>,
    ) -> Result<Vc<ResolveResultOption>> {
        let stem = fs_path.file_stem();
        let stem = stem.unwrap_or_default();
        let stem = stem.replace(".shared-runtime", "");

        let resource_request = format!(
            "next/dist/server/route-modules/{}/vendored/contexts/{}.js",
            match self.server_context_type {
                ServerContextType::AppRoute { .. } => "app-route",
                ServerContextType::AppSSR { .. } | ServerContextType::AppRSC { .. } => "app-page",
                // Use default pages context for all other contexts.
                _ => "pages",
            },
            stem
        );

        let raw_fs_path = fs_path.clone();
        let path = raw_fs_path.path.to_string();

        // Find the starting index of 'next/dist' and slice from that point. It should
        // always be found since the glob pattern above is specific enough.
        let starting_index = path.find("next/dist").unwrap();

        let (base, _) = path.split_at(starting_index);

        let new_path = fs_path
            .root()
            .await?
            .join(&format!("{base}/{resource_request}"))?;

        Ok(Vc::cell(Some(
            ResolveResult::source(ResolvedVc::upcast(
                FileSource::new(new_path).to_resolved().await?,
            ))
            .resolved_cell(),
        )))
    }
}

#[turbo_tasks::value]
pub(crate) struct NextSharedRuntimeResolvePlugin {
    condition: ResolvedVc<AfterResolvePluginCondition>,
}

#[turbo_tasks::value_impl]
impl NextSharedRuntimeResolvePlugin {
    #[turbo_tasks::function]
    pub async fn new() -> Result<Vc<Self>> {
        let condition = AfterResolvePluginCondition::new_with_glob(
            None,
            Glob::new(
                rcstr!("**/next/dist/esm/**/*.shared-runtime.js"),
                GlobOptions::default(),
            ),
        )
        .to_resolved()
        .await?;
        Ok(NextSharedRuntimeResolvePlugin { condition }.cell())
    }
}

#[turbo_tasks::value_impl]
impl AfterResolvePlugin for NextSharedRuntimeResolvePlugin {
    #[turbo_tasks::plain_function]
    fn after_resolve_condition(&self) -> Vc<AfterResolvePluginCondition> {
        *self.condition
    }

    #[turbo_tasks::function]
    async fn after_resolve(
        self: Vc<Self>,
        fs_path: FileSystemPath,
        _lookup_path: FileSystemPath,
        _reference_type: ReferenceType,
        _request: Vc<Request>,
    ) -> Result<Vc<ResolveResultOption>> {
        let raw_fs_path = fs_path.clone();
        let modified_path = raw_fs_path.path.replace("next/dist/esm/", "next/dist/");
        let new_path = fs_path.root().await?.join(&modified_path)?;
        Ok(Vc::cell(Some(
            ResolveResult::source(ResolvedVc::upcast(
                FileSource::new(new_path).to_resolved().await?,
            ))
            .resolved_cell(),
        )))
    }
}

/// Subdirectories under `next/dist/` whose browser modules have ESM counterparts under
/// `next/dist/esm/` and must be canonicalized so singletons never split across CJS and ESM.
const CLIENT_ESM_ELIGIBLE_DIRS: &[&str] = &[
    "api/",
    "client/",
    "shared/",
    "lib/",
    "pages/",
    "next-devtools/userspace/",
    "next-devtools/shared/",
];

/// Public default-export entrypoints under `next/dist/{,esm/}` that need a virtual CommonJS
/// compatibility bridge when targeted by `require(...)`.
const CJS_DEFAULT_INTEROP_SUBPATHS: &[&str] = &[
    "api/link.js",
    "client/link.js",
    "client/app-dir/link.js",
    "api/router.js",
    "client/router.js",
    "client/with-router.js",
    "api/image.js",
    "shared/lib/image-external.js",
    "client/legacy/image.js",
    "api/head.js",
    "shared/lib/head.js",
    "client/components/noop-head.js",
    "api/script.js",
    "client/script.js",
    "api/dynamic.js",
    "api/app-dynamic.js",
    "shared/lib/dynamic.js",
    "shared/lib/app-dynamic.js",
    "api/form.js",
    "client/form.js",
    "client/app-dir/form.js",
    "api/error.js",
    "pages/_error.js",
    "api/app.js",
    "pages/_app.js",
];

fn is_client_esm_eligible_subpath(subpath: &str) -> bool {
    CLIENT_ESM_ELIGIBLE_DIRS
        .iter()
        .any(|dir| subpath.starts_with(dir))
}

fn is_cjs_default_interop_subpath(subpath: &str) -> bool {
    CJS_DEFAULT_INTEROP_SUBPATHS.contains(&subpath)
}

fn client_esm_resolve_glob() -> RcStr {
    let mut patterns =
        Vec::with_capacity(CLIENT_ESM_ELIGIBLE_DIRS.len() + CJS_DEFAULT_INTEROP_SUBPATHS.len());
    for dir in CLIENT_ESM_ELIGIBLE_DIRS {
        patterns.push(format!("{dir}**/*.js"));
    }
    for subpath in CJS_DEFAULT_INTEROP_SUBPATHS {
        patterns.push(format!("esm/{subpath}"));
    }
    format!("**/next/dist/{{{}}}", patterns.join(",")).into()
}

/// If `path` points to an eligible non-ESM file under `next_package_dist` (`next/dist/...`),
/// returns its `next/dist/esm/...` counterpart when that file exists on disk.
///
/// Checking existence avoids turning a valid non-ESM file (e.g. non-JS assets or files only
/// emitted under `dist/`) into a not-found error on a remapped path.
pub(crate) async fn client_esm_counterpart(
    next_package_dist: &FileSystemPath,
    path: &FileSystemPath,
) -> Result<Option<FileSystemPath>> {
    let Some(rest) = next_package_dist.get_path_to(path) else {
        return Ok(None);
    };
    if rest.starts_with("esm/") || !is_client_esm_eligible_subpath(rest) {
        return Ok(None);
    }
    let candidate = next_package_dist.join(&format!("esm/{rest}"))?;
    if matches!(*candidate.get_type().await?, FileSystemEntryType::File) {
        Ok(Some(candidate))
    } else {
        Ok(None)
    }
}

/// Client-side canonicalization and CommonJS default-export bridge plugin.
///
/// 1. Canonicalizes any browser import landing on an eligible `next/dist/...` directory (see
///    [`CLIENT_ESM_ELIGIBLE_DIRS`]) to its `next/dist/esm/...` counterpart so `*.shared-runtime.js`
///    React Contexts, `singletonRouter`, and dev overlay/devtools modules never split across dual
///    CJS/ESM module instances.
/// 2. For CommonJS `require(...)` callers targeting public default-export entrypoints (e.g.
///    `require('next/link')`, `require('next/router')`), returns a tiny virtual CJS-compat bridge
///    that requires the exact same canonical ESM module and attaches named-export descriptors onto
///    `mod.default` without eagerly invoking getters (critical for `singletonRouter`). ESM `import`
///    callers bypass the bridge completely.
#[turbo_tasks::value]
pub(crate) struct NextClientEsmResolvePlugin {
    condition: ResolvedVc<AfterResolvePluginCondition>,
    next_package_dist: FileSystemPath,
}

#[turbo_tasks::value_impl]
impl NextClientEsmResolvePlugin {
    #[turbo_tasks::function]
    pub async fn new(next_package: FileSystemPath) -> Result<Vc<Self>> {
        // Match all non-ESM eligible `next/dist/.../**/*.js` files so they are canonicalized to
        // `next/dist/esm/`, plus only the public default-export entrypoints already under
        // `next/dist/esm/` that may need a virtual CJS-compat bridge when targeted by
        // `require(...)`. Avoiding a blanket `next/dist/esm/**/*.js` glob keeps internal
        // ESM-to-ESM imports inside Next.js from invoking this plugin at all.
        let condition = AfterResolvePluginCondition::new_with_glob(
            None,
            Glob::new(client_esm_resolve_glob(), GlobOptions::default()),
        )
        .to_resolved()
        .await?;
        let next_package_dist = next_package.join("dist")?;
        Ok(NextClientEsmResolvePlugin {
            condition,
            next_package_dist,
        }
        .cell())
    }
}

/// Checks whether `lookup_path` (which is the issuer's parent directory) lies inside a
/// server/build-only Next.js internal directory (e.g. `next/dist/server` or
/// `next/dist/server/api-utils`).
fn is_excluded_server_issuer(
    lookup_path: &FileSystemPath,
    next_package_dist: &FileSystemPath,
) -> bool {
    let Some(rest) = next_package_dist.get_path_to(lookup_path) else {
        return false;
    };
    let rest = rest.strip_prefix("esm/").unwrap_or(rest);
    const EXCLUDED_DIRS: &[&str] = &[
        "server/",
        "build/",
        "export/",
        "cli/",
        "telemetry/",
        "trace/",
        "diagnostics/",
        "compiled/next-server/",
    ];
    EXCLUDED_DIRS
        .iter()
        .any(|dir| rest == &dir[..dir.len() - 1] || rest.starts_with(dir))
}

/// Builds the virtual CommonJS default-export bridge for `dist/cjs-compat/{subpath}` in a task
/// keyed only on `(next_package_dist, subpath)`.
///
/// `NextClientEsmResolvePlugin::after_resolve` is keyed on `(self, fs_path, lookup_path,
/// reference_type, request)`. Allocating `FileContent::Content(...).cell()` directly inside
/// `after_resolve` would produce distinct `FileContent`, `AssetContent`, and `VirtualSource` cells
/// for different importers of the same bridge (different `lookup_path` or `dist/` vs `dist/esm/`
/// `fs_path`), resulting in duplicate modules with colliding `AssetIdent`s in `SingleModuleGraph`.
#[turbo_tasks::function]
async fn cjs_compat_bridge_source(
    next_package_dist: FileSystemPath,
    subpath: RcStr,
) -> Result<Vc<VirtualSource>> {
    let compat_path = next_package_dist.join(&format!("cjs-compat/{subpath}"))?;
    let depth = subpath.matches('/').count() + 1;
    let rel_prefix = "../".repeat(depth);
    let esm_request = format!("{rel_prefix}esm/{subpath}");
    // `mod` is the sealed ESM namespace object; `def = mod.default` is the default export value
    // itself (e.g. a React component function/class or the plain `singletonRouter` object), which
    // is normally extensible. Guarding with `Object.isExtensible(def)` falls back safely to `mod`
    // if a default export is ever frozen or itself a module namespace.
    let bridge_code = formatdoc! {
        r#"
        'use turbopack: no side effects';
        var mod = require({esm_request:?});
        var def = mod.default;
        var canReuse =
          (typeof def === 'function' || (typeof def === 'object' && def !== null)) &&
          (typeof def.__esModule === 'undefined' || (def.__esModule === true && def.default === def));
        if (canReuse && Object.isExtensible(def)) {{
          if (typeof def.__esModule === 'undefined') {{
            Object.defineProperty(def, '__esModule', {{ value: true }});
          }}
          var keys = Object.keys(mod);
          for (var i = 0; i < keys.length; i++) {{
            var key = keys[i];
            if (!Object.prototype.hasOwnProperty.call(def, key)) {{
              var desc = Object.getOwnPropertyDescriptor(mod, key);
              if (desc) {{
                Object.defineProperty(
                  def,
                  key,
                  'get' in desc
                    ? {{ enumerable: true, configurable: true, get: desc.get }}
                    : {{ enumerable: true, configurable: true, writable: true, value: desc.value }}
                );
              }}
            }}
          }}
          module.exports = def;
        }} else if (canReuse && def.__esModule === true) {{
          module.exports = def;
        }} else {{
          module.exports = mod;
        }}
        "#
    };
    Ok(VirtualSource::new(
        compat_path,
        AssetContent::file(FileContent::Content(bridge_code.into()).cell()),
    ))
}

#[turbo_tasks::value_impl]
impl AfterResolvePlugin for NextClientEsmResolvePlugin {
    #[turbo_tasks::plain_function]
    fn after_resolve_condition(&self) -> Vc<AfterResolvePluginCondition> {
        *self.condition
    }

    #[turbo_tasks::function]
    async fn after_resolve(
        self: Vc<Self>,
        fs_path: FileSystemPath,
        lookup_path: FileSystemPath,
        reference_type: ReferenceType,
        _request: Vc<Request>,
    ) -> Result<Vc<ResolveResultOption>> {
        let this = self.await?;
        let Some(rest) = this.next_package_dist.get_path_to(&fs_path) else {
            return Ok(Vc::cell(None));
        };

        let (is_already_esm, subpath) = match rest.strip_prefix("esm/") {
            Some(s) => (true, s),
            None => (false, rest),
        };

        if !is_client_esm_eligible_subpath(subpath) {
            return Ok(Vc::cell(None));
        }

        // Do not rewrite general imports originating from server/build-only CJS internals
        // (e.g. when a page erroneously imports `next/dist/compiled/next-server/...` or
        // `next/dist/server/api-utils`). Rewriting their `next/dist/shared/...` imports into
        // `next/dist/esm/` causes relative imports inside `dist/esm/` to look for
        // `dist/esm/{telemetry,trace}/` and duplicates server error traces across both `dist/`
        // and `dist/esm/`. Still canonicalize `*.shared-runtime.js` React Context singletons
        // and pure-constant `lib/constants.js` (zero runtime imports) so singletons and
        // constants never split across CJS and ESM.
        if is_excluded_server_issuer(&lookup_path, &this.next_package_dist)
            && !subpath.ends_with(".shared-runtime.js")
            && subpath != "lib/constants.js"
        {
            return Ok(Vc::cell(None));
        }

        let esm_path = if is_already_esm {
            fs_path.clone()
        } else {
            let Some(candidate) = client_esm_counterpart(&this.next_package_dist, &fs_path).await?
            else {
                return Ok(Vc::cell(None));
            };
            candidate
        };

        let is_from_cjs_compat = this
            .next_package_dist
            .get_path_to(&lookup_path)
            .is_some_and(|rel| rel == "cjs-compat" || rel.starts_with("cjs-compat/"));

        if matches!(reference_type, ReferenceType::CommonJs(_))
            && !is_from_cjs_compat
            && is_cjs_default_interop_subpath(subpath)
        {
            let source =
                cjs_compat_bridge_source(this.next_package_dist.clone(), RcStr::from(subpath))
                    .to_resolved()
                    .await?;
            return Ok(Vc::cell(Some(
                ResolveResult::source(ResolvedVc::upcast(source)).resolved_cell(),
            )));
        }

        if !is_already_esm {
            return Ok(Vc::cell(Some(
                ResolveResult::source(ResolvedVc::upcast(
                    FileSource::new(esm_path).to_resolved().await?,
                ))
                .resolved_cell(),
            )));
        }

        Ok(Vc::cell(None))
    }
}

#[cfg(test)]
mod tests {
    use anyhow::Result;
    use turbo_rcstr::{RcStr, rcstr};
    use turbo_tasks::{ResolvedVc, Vc};
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
    use turbo_tasks_fs::{
        DiskFileSystem, FileSystem,
        glob::{Glob, GlobOptions},
    };
    use turbopack_core::{
        asset::{Asset, AssetContent},
        reference_type::{
            CommonJsReferenceSubType, EcmaScriptModulesReferenceSubType, ReferenceType,
        },
        resolve::{
            ResolveResultItem, parse::Request, pattern::Pattern, plugin::AfterResolvePlugin,
        },
        source::Source,
    };

    use super::{
        CJS_DEFAULT_INTEROP_SUBPATHS, CLIENT_ESM_ELIGIBLE_DIRS, NextClientEsmResolvePlugin,
        client_esm_counterpart, client_esm_resolve_glob, is_excluded_server_issuer,
    };

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_client_esm_resolve_plugin_deduplicates_cjs_compat_bridge_sources() {
        let scratch = tempfile::tempdir().unwrap();
        let root = scratch.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("node_modules/next/dist/api")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/next/dist/esm/api")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/next/dist/client")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/my-next/dist/client")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/my-next/dist/esm/client")).unwrap();
        std::fs::write(
            root.join("node_modules/next/dist/api/script.js"),
            "module.exports = {};",
        )
        .unwrap();
        std::fs::write(
            root.join("node_modules/next/dist/esm/api/script.js"),
            "export default function Script() {}",
        )
        .unwrap();
        std::fs::write(
            root.join("node_modules/next/dist/client/only-cjs.js"),
            "module.exports = {};",
        )
        .unwrap();
        std::fs::write(
            root.join("node_modules/my-next/dist/client/widget.js"),
            "module.exports = {};",
        )
        .unwrap();
        std::fs::write(
            root.join("node_modules/my-next/dist/esm/client/widget.js"),
            "export default {};",
        )
        .unwrap();
        let root: RcStr = root.to_str().unwrap().into();

        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            #[turbo_tasks::function(operation, root)]
            async fn verify_dedup(root: RcStr) -> Result<()> {
                let fs = DiskFileSystem::new(rcstr!("test"), Vc::cell(root));
                let fs_root = fs.root().owned().await?;
                let next_package = fs_root.join("node_modules/next")?;
                let next_package_dist = next_package.join("dist")?;
                let plugin = NextClientEsmResolvePlugin::new(next_package.clone());

                // Verify the generated glob matches every eligible directory and CJS interop
                // subpath while skipping general `dist/esm/` and excluded `dist/server/` files.
                let glob = Glob::new(client_esm_resolve_glob(), GlobOptions::default()).await?;
                for dir in CLIENT_ESM_ELIGIBLE_DIRS {
                    assert!(
                        glob.matches(&format!("node_modules/next/dist/{dir}foo/bar.js")),
                        "glob should match eligible dir {dir}"
                    );
                }
                for subpath in CJS_DEFAULT_INTEROP_SUBPATHS {
                    assert!(
                        glob.matches(&format!("node_modules/next/dist/{subpath}")),
                        "glob should match CJS subpath {subpath}"
                    );
                    assert!(
                        glob.matches(&format!("node_modules/next/dist/esm/{subpath}")),
                        "glob should match ESM bridge subpath {subpath}"
                    );
                }
                assert!(!glob.matches("node_modules/next/dist/esm/client/index.js"));
                assert!(!glob.matches("node_modules/next/dist/server/app-render.js"));

                // Verify shared `client_esm_counterpart` helper.
                let esm_script = next_package.join("dist/esm/api/script.js")?;
                let cjs_script = next_package.join("dist/api/script.js")?;
                assert_eq!(
                    client_esm_counterpart(&next_package_dist, &cjs_script).await?,
                    Some(esm_script.clone())
                );
                assert_eq!(
                    client_esm_counterpart(&next_package_dist, &esm_script).await?,
                    None
                );
                assert_eq!(
                    client_esm_counterpart(
                        &next_package_dist,
                        &next_package.join("dist/client/only-cjs.js")?,
                    )
                    .await?,
                    None
                );
                assert_eq!(
                    client_esm_counterpart(
                        &next_package_dist,
                        &fs_root.join("node_modules/my-next/dist/client/widget.js")?,
                    )
                    .await?,
                    None
                );

                // Verify `is_excluded_server_issuer` without allocations.
                assert!(is_excluded_server_issuer(
                    &next_package.join("dist/server")?,
                    &next_package_dist
                ));
                assert!(is_excluded_server_issuer(
                    &next_package.join("dist/server/api-utils")?,
                    &next_package_dist
                ));
                assert!(is_excluded_server_issuer(
                    &next_package.join("dist/esm/build/webpack/loaders/next-flight-loader")?,
                    &next_package_dist
                ));
                assert!(!is_excluded_server_issuer(
                    &next_package.join("dist/client")?,
                    &next_package_dist
                ));
                assert!(!is_excluded_server_issuer(
                    &fs_root.join("app")?,
                    &next_package_dist
                ));

                let request = Request::parse(Pattern::Constant(rcstr!("next/script")));
                let cjs_ref = ReferenceType::CommonJs(CommonJsReferenceSubType::Undefined);

                async fn extract_source(
                    res: Vc<turbopack_core::resolve::ResolveResultOption>,
                ) -> Result<ResolvedVc<Box<dyn Source>>> {
                    let result = res.await?.expect("expected bridge resolve result").await?;
                    match result.primary.first() {
                        Some((_, ResolveResultItem::Source(source))) => Ok(*source),
                        other => anyhow::bail!("expected primary Source, got {other:?}"),
                    }
                }

                // Two distinct issuers requiring the same `next/script` entrypoint must share the
                // exact same `VirtualSource` cell identity so `SingleModuleGraph` never sees
                // duplicate module idents.
                let from_app = extract_source(plugin.after_resolve(
                    esm_script.clone(),
                    fs_root.join("app")?,
                    cjs_ref.clone(),
                    request,
                ))
                .await?;
                let from_pkg = extract_source(plugin.after_resolve(
                    esm_script.clone(),
                    fs_root.join("node_modules/legacy-cjs-consumer")?,
                    cjs_ref.clone(),
                    request,
                ))
                .await?;
                // A direct CJS `next/dist/api/script.js` require must also share the same bridge
                // cell as an aliased `next/dist/esm/api/script.js` require.
                let from_cjs_path = extract_source(plugin.after_resolve(
                    cjs_script.clone(),
                    fs_root.join("pages")?,
                    cjs_ref.clone(),
                    request,
                ))
                .await?;

                assert_eq!(from_app, from_pkg);
                assert_eq!(from_app, from_cjs_path);
                assert_eq!(
                    from_app.ident().await?.path,
                    next_package.join("dist/cjs-compat/api/script.js")?
                );
                let AssetContent::File(file_content) = &*from_app.content().await? else {
                    anyhow::bail!("expected file content for bridge source");
                };
                let file_content = file_content.await?;
                let bridge_text = file_content
                    .as_content()
                    .expect("expected bridge bytes")
                    .content()
                    .to_str()?;
                assert!(bridge_text.starts_with("'use turbopack: no side effects';\n"));

                // The bridge's own `require("../esm/api/script.js")` must bypass bridge creation.
                let from_bridge = plugin
                    .after_resolve(
                        esm_script.clone(),
                        next_package.join("dist/cjs-compat/api")?,
                        cjs_ref,
                        request,
                    )
                    .await?;
                assert!(from_bridge.is_none());

                // ESM imports canonicalize `dist/api/script.js` directly to
                // `dist/esm/api/script.js` without creating a bridge.
                let esm_canonical = extract_source(plugin.after_resolve(
                    cjs_script,
                    fs_root.join("app")?,
                    ReferenceType::EcmaScriptModules(EcmaScriptModulesReferenceSubType::Undefined),
                    request,
                ))
                .await?;
                assert_eq!(esm_canonical.ident().await?.path, esm_script);

                Ok(())
            }

            verify_dedup(root).read_strongly_consistent().await?;
            Ok(())
        })
        .await
        .unwrap();
    }
}
