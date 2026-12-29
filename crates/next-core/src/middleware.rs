use anyhow::Result;
use async_trait::async_trait;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc, fxindexmap};
use turbo_tasks_fs::FileSystemPath;
use turbopack_core::{
    context::AssetContext,
    file_source::FileSource,
    issue::{Issue, IssueExt, IssueSeverity, IssueStage, StyledString},
    module::Module,
    module_graph::binding_usage_info::ModuleExportUsageInfo,
    reference_type::ReferenceType,
};
use turbopack_ecmascript::chunk::{EcmascriptChunkPlaceable, EcmascriptExports};

use crate::{next_config::NextConfig, util::load_next_js_template};

#[turbo_tasks::function]
pub async fn middleware_files(
    page_extensions: Vc<Vec<RcStr>>,
    go_routes: Vc<bool>,
) -> Result<Vc<Vec<RcStr>>> {
    let extensions = page_extensions.await?;
    // `proxy.go` is only a convention file when Go routes are enabled, so an
    // unrelated Go file at the project root does not change JavaScript apps.
    let go_files = if *go_routes.await? {
        vec![rcstr!("proxy.go"), rcstr!("src/proxy.go")]
    } else {
        Vec::new()
    };
    let files = ["middleware.", "src/middleware.", "proxy.", "src/proxy."]
        .into_iter()
        .flat_map(|f| {
            extensions
                .iter()
                .map(move |ext| String::from(f) + ext.as_str())
                .map(RcStr::from)
        })
        .chain(go_files)
        .collect();
    Ok(Vc::cell(files))
}

#[turbo_tasks::function]
pub async fn get_middleware_module(
    asset_context: Vc<Box<dyn AssetContext>>,
    project_root: FileSystemPath,
    userland_module: ResolvedVc<Box<dyn Module>>,
    is_proxy: bool,
    next_config: Vc<NextConfig>,
) -> Result<Vc<Box<dyn Module>>> {
    const INNER: &str = "INNER_MIDDLEWARE_MODULE";

    let (file_type, function_name, page_path) = if is_proxy {
        ("Proxy", "proxy", "/proxy")
    } else {
        ("Middleware", "middleware", "/middleware")
    };

    // Validate that the module has the required exports
    if let Some(ecma_module) =
        ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(userland_module)
    {
        let exports = ecma_module.get_exports().await?;

        // Check if the module has the required exports
        let has_valid_export = match &*exports {
            // ESM modules - check for named or default export (including `export * from`)
            EcmascriptExports::EsmExports(exports) => {
                let esm_exports = exports.await?;
                let has_direct = esm_exports.exports.contains_key("default")
                    || esm_exports.exports.contains_key(function_name);
                if has_direct || esm_exports.star_exports.is_empty() {
                    has_direct
                } else {
                    let exports = exports.expand_exports(ModuleExportUsageInfo::all()).await?;
                    exports.exports.contains_key(function_name)
                        || !exports.dynamic_exports.is_empty()
                }
            }
            // CommonJS modules are valid (they can have module.exports or exports.default)
            EcmascriptExports::CommonJs(_) | EcmascriptExports::Value => true,
            // DynamicNamespace might be valid for certain module types
            EcmascriptExports::DynamicNamespace => true,
            // None/Unknown likely indicate parsing errors - skip validation
            // The parsing error will be emitted separately by Turbopack
            EcmascriptExports::None | EcmascriptExports::Unknown => true,
            // EmptyCommonJs is a legitimate case of missing exports
            EcmascriptExports::EmptyCommonJs => false,
        };

        if !has_valid_export {
            MiddlewareMissingExportIssue {
                file_type: file_type.into(),
                function_name: function_name.into(),
                file_path: userland_module.ident().await?.path.clone(),
            }
            .resolved_cell()
            .emit();

            // Continue execution instead of bailing - let the module be processed anyway
            // The runtime template will still catch this at runtime
        }
    }
    // If we can't cast to EcmascriptChunkPlaceable, continue without validation
    // (might be a special module type that doesn't support export checking)
    let mut incremental_cache_handler_import = None;
    let mut cache_handler_inner_assets = fxindexmap! {};

    for cache_handler_path in next_config
        .cache_handler(project_root.clone())
        .await?
        .into_iter()
    {
        let cache_handler_inner = rcstr!("INNER_INCREMENTAL_CACHE_HANDLER");
        incremental_cache_handler_import = Some(cache_handler_inner.clone());
        let cache_handler_module = asset_context
            .process(
                Vc::upcast(FileSource::new(cache_handler_path.clone())),
                ReferenceType::Undefined,
            )
            .module()
            .to_resolved()
            .await?;
        cache_handler_inner_assets.insert(cache_handler_inner, cache_handler_module);
    }

    // Load the file from the next.js codebase.
    let source = load_next_js_template(
        "middleware.js",
        project_root,
        [("VAR_USERLAND", INNER), ("VAR_DEFINITION_PAGE", page_path)],
        [],
        [(
            "incrementalCacheHandler",
            incremental_cache_handler_import.as_deref(),
        )],
    )
    .await?;

    let mut inner_assets = fxindexmap! {
        rcstr!(INNER) => userland_module
    };
    inner_assets.extend(cache_handler_inner_assets);

    let module = asset_context
        .process(
            source,
            ReferenceType::Internal(ResolvedVc::cell(inner_assets.into())),
        )
        .module();

    Ok(module)
}

#[turbo_tasks::value]
struct MiddlewareMissingExportIssue {
    file_type: RcStr,     // "Proxy" or "Middleware"
    function_name: RcStr, // "proxy" or "middleware"
    file_path: FileSystemPath,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Issue for MiddlewareMissingExportIssue {
    fn stage(&self) -> IssueStage {
        IssueStage::Transform
    }

    fn severity(&self) -> IssueSeverity {
        IssueSeverity::Error
    }

    async fn file_path(&self) -> Result<FileSystemPath> {
        Ok(self.file_path.clone())
    }

    async fn title(&self) -> Result<StyledString> {
        let title_text = format!(
            "{} is missing expected function export name",
            self.file_type
        );
        Ok(StyledString::Text(title_text.into()))
    }

    async fn description(&self) -> Result<Option<StyledString>> {
        let type_description = if self.file_type == "Proxy" {
            "proxy (previously called middleware)"
        } else {
            "middleware"
        };

        let migration_bullet = if self.file_type == "Proxy" {
            "- You are migrating from `middleware` to `proxy`, but haven't updated the exported \
             function.\n"
        } else {
            ""
        };

        // Rest of the message goes in description to avoid formatIssue indentation
        let description_text = format!(
            "This function is what Next.js runs for every request handled by this {}.\n\n\
             Why this happens:\n\
             {}\
             - The file exists but doesn't export a function.\n\
             - The export is not a function (e.g., an object or constant).\n\
             - There's a syntax error preventing the export from being recognized.\n\n\
             To fix it:\n\
             - Ensure this file has either a default or \"{}\" function export.\n\n\
             Learn more: https://nextjs.org/docs/messages/middleware-to-proxy",
            type_description, migration_bullet, self.function_name
        );

        Ok(Some(StyledString::Text(description_text.into())))
    }
}
