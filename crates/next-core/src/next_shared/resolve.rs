use anyhow::Result;
use async_trait::async_trait;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::{
    FileContent, FileSystemEntryType, FileSystemPath,
    glob::{Glob, GlobOptions},
};
use turbopack_core::{
    asset::AssetContent,
    file_source::FileSource,
    ident::AssetIdent,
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

/// Client-side canonicalization and CommonJS default-export bridge plugin.
///
/// 1. Canonicalizes any browser import landing on
///    `next/dist/{api,client,shared,lib,pages,next-devtools/{userspace,shared}}/**/*.js` to its
///    `next/dist/esm/...` counterpart so `*.shared-runtime.js` React Contexts, `singletonRouter`,
///    and dev overlay/devtools modules never split across dual CJS/ESM module instances.
/// 2. For CommonJS `require(...)` callers targeting public default-export entrypoints (e.g.
///    `require('next/link')`, `require('next/router')`), returns a tiny virtual CJS-compat bridge
///    that requires the exact same canonical ESM module and attaches named-export descriptors onto
///    `mod.default` without eagerly invoking getters (critical for `singletonRouter`). ESM `import`
///    callers bypass the bridge completely.
#[turbo_tasks::value]
pub(crate) struct NextClientEsmResolvePlugin {
    condition: ResolvedVc<AfterResolvePluginCondition>,
    next_package: FileSystemPath,
}

#[turbo_tasks::value_impl]
impl NextClientEsmResolvePlugin {
    #[turbo_tasks::function]
    pub async fn new(next_package: FileSystemPath) -> Result<Vc<Self>> {
        // Match all non-ESM
        // `next/dist/{api,client,shared,lib,pages,next-devtools/{userspace,shared}}/**/*.js` so
        // they are canonicalized to `next/dist/esm/`, plus only the public default-export
        // entrypoints already under `next/dist/esm/` that may need a virtual CJS-compat bridge
        // when targeted by `require(...)`. Avoiding a blanket `next/dist/esm/**/*.js` glob keeps
        // internal ESM-to-ESM imports inside Next.js from invoking this plugin at all.
        let condition = AfterResolvePluginCondition::new_with_glob(
            None,
            Glob::new(
                RcStr::from(concat!(
                    "**/next/dist/{{api,client,shared,lib,pages,",
                    "next-devtools/{userspace,shared}}/**/*.js,",
                    "esm/{api/{link,router,image,head,script,dynamic,app-dynamic,form,error,app},",
                    "client/{link,app-dir/link,router,with-router,legacy/image,",
                    "components/noop-head,script,form,app-dir/form},",
                    "shared/lib/{image-external,head,dynamic,app-dynamic},",
                    "pages/{_error,_app}}.js}",
                )),
                GlobOptions::default(),
            ),
        )
        .to_resolved()
        .await?;
        Ok(NextClientEsmResolvePlugin {
            condition,
            next_package,
        }
        .cell())
    }
}

fn is_cjs_default_interop_subpath(subpath: &str) -> bool {
    matches!(
        subpath,
        "api/link.js"
            | "client/link.js"
            | "client/app-dir/link.js"
            | "api/router.js"
            | "client/router.js"
            | "client/with-router.js"
            | "api/image.js"
            | "shared/lib/image-external.js"
            | "client/legacy/image.js"
            | "api/head.js"
            | "shared/lib/head.js"
            | "client/components/noop-head.js"
            | "api/script.js"
            | "client/script.js"
            | "api/dynamic.js"
            | "api/app-dynamic.js"
            | "shared/lib/dynamic.js"
            | "shared/lib/app-dynamic.js"
            | "api/form.js"
            | "client/form.js"
            | "client/app-dir/form.js"
            | "api/error.js"
            | "pages/_error.js"
            | "api/app.js"
            | "pages/_app.js"
    )
}

/// Checks whether `lookup_path` (which is the issuer's parent directory) lies inside a
/// server/build-only Next.js internal directory (e.g. `next/dist/server` or
/// `next/dist/server/api-utils`).
fn is_excluded_server_issuer(lookup_path: &FileSystemPath, next_package: &FileSystemPath) -> bool {
    let Some(rel) = next_package.get_path_to(lookup_path) else {
        return false;
    };
    let Some(rest) = rel.strip_prefix("dist/") else {
        return false;
    };
    let rest = rest.strip_prefix("esm/").unwrap_or(rest);
    // `next-flight-loader/action-client-wrapper.js` runs in the browser client layer for Server
    // Actions and re-exports `next/dist/client/{app-call-server,app-find-source-map-url}`.
    if rest == "build/webpack/loaders/next-flight-loader" {
        return false;
    }
    const EXCLUDED_DIRS: &[&str] = &[
        "server",
        "build",
        "export",
        "cli",
        "telemetry",
        "trace",
        "diagnostics",
        "compiled/next-server",
    ];
    EXCLUDED_DIRS
        .iter()
        .any(|dir| rest == *dir || rest.starts_with(&format!("{dir}/")))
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
        let Some(rel_in_next) = this.next_package.get_path_to(&fs_path) else {
            return Ok(Vc::cell(None));
        };
        let Some(rest) = rel_in_next.strip_prefix("dist/") else {
            return Ok(Vc::cell(None));
        };

        let (is_already_esm, subpath) = match rest.strip_prefix("esm/") {
            Some(s) => (true, s),
            None => (false, rest),
        };

        let is_eligible_dir = subpath.starts_with("api/")
            || subpath.starts_with("client/")
            || subpath.starts_with("shared/")
            || subpath.starts_with("lib/")
            || subpath.starts_with("pages/")
            || subpath.starts_with("next-devtools/userspace/")
            || subpath.starts_with("next-devtools/shared/");
        if !is_eligible_dir {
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
        if is_excluded_server_issuer(&lookup_path, &this.next_package)
            && !subpath.ends_with(".shared-runtime.js")
            && subpath != "lib/constants.js"
        {
            return Ok(Vc::cell(None));
        }

        let esm_path = if is_already_esm {
            fs_path.clone()
        } else {
            let candidate = this.next_package.join(&format!("dist/esm/{subpath}"))?;
            if !matches!(*candidate.get_type().await?, FileSystemEntryType::File) {
                return Ok(Vc::cell(None));
            }
            candidate
        };

        let is_from_cjs_compat = this
            .next_package
            .get_path_to(&lookup_path)
            .is_some_and(|rel| rel == "dist/cjs-compat" || rel.starts_with("dist/cjs-compat/"));

        if matches!(reference_type, ReferenceType::CommonJs(_))
            && !is_from_cjs_compat
            && is_cjs_default_interop_subpath(subpath)
        {
            let compat_path = this
                .next_package
                .join(&format!("dist/cjs-compat/{subpath}"))?;
            let depth = subpath.matches('/').count() + 1;
            let rel_prefix = "../".repeat(depth);
            let esm_request = format!("{rel_prefix}esm/{subpath}");
            let bridge_code = format!(
                "var mod = require({esm_request:?});\nvar def = mod.default;\nvar canReuse = \
                 (typeof def === 'function' || (typeof def === 'object' && def !== null)) && \
                 (typeof def.__esModule === 'undefined' || (def.__esModule === true && \
                 def.default === def));\nif (canReuse && Object.isExtensible(def)) {{\nif (typeof \
                 def.__esModule === 'undefined') {{\nObject.defineProperty(def, '__esModule', {{ \
                 value: true }});\n}}\nvar keys = Object.keys(mod);\nfor (var i = 0; i < \
                 keys.length; i++) {{\nvar key = keys[i];\nif \
                 (!Object.prototype.hasOwnProperty.call(def, key)) {{\nvar desc = \
                 Object.getOwnPropertyDescriptor(mod, key);\nif (desc) \
                 {{\nObject.defineProperty(def, key, 'get' in desc ? {{ enumerable: true, \
                 configurable: true, get: desc.get }} : {{ enumerable: true, configurable: true, \
                 writable: true, value: desc.value }});\n}}\n}}\n}}\nmodule.exports = def;\n}} \
                 else if (canReuse && def.__esModule === true) {{\nmodule.exports = def;\n}} else \
                 {{\nmodule.exports = mod;\n}}\n"
            );
            let ident = AssetIdent::from_path(compat_path).into_vc();
            let source = VirtualSource::new_with_ident(
                ident,
                AssetContent::file(FileContent::Content(bridge_code.into()).cell()),
            )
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
