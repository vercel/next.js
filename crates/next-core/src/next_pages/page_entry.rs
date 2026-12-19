use std::io::Write;

use anyhow::Result;
use bincode::{Decode, Encode};
use serde::Serialize;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc, fxindexmap};
use turbo_tasks_fs::{File, FileContent, FileSystemPath, rope::RopeBuilder};
use turbopack_core::{
    asset::{Asset, AssetContent},
    context::AssetContext,
    file_source::FileSource,
    module::Module,
    reference_type::{EntryReferenceSubType, ReferenceType},
    source::Source,
    virtual_source::VirtualSource,
};

use crate::{
    next_config::NextConfig,
    next_edge::entry::wrap_edge_entry,
    pages_structure::{PagesStructure, PagesStructureItem},
    util::{NextRuntime, file_content_rope, load_next_js_template, pages_function_name},
};

/// The kind of entry a pages router route is compiled to.
#[turbo_tasks::task_input]
#[derive(PartialEq, Eq, Clone, Copy, Debug, Hash, Encode, Decode)]
pub enum PagesEntryKind {
    /// A page.
    Page,
    /// A page's data route. This is used in development to tell changes to a page's server props
    /// apart from changes to its template.
    Data,
    /// An API route.
    Api,
}

impl PagesEntryKind {
    /// The reference type to process the route's entry module with, and for pages also `_app`,
    /// `_document` and `_error`.
    pub fn reference_type(self) -> ReferenceType {
        ReferenceType::Entry(EntryReferenceSubType {
            // Nothing imports a route's entry module, only the route template, which reads its
            // whole namespace. Keeping it whole lets HMR follow it when an edit adds or removes a
            // reexport.
            standalone: true,
            tag: matches!(self, PagesEntryKind::Data).then_some(PAGE_DATA_ENTRY_TAG.clone()),
        })
    }

    fn is_page(self) -> bool {
        matches!(self, PagesEntryKind::Page | PagesEntryKind::Data)
    }
}

/// The [`EntryReferenceSubType::tag`] of a page's data route entry.
pub static PAGE_DATA_ENTRY_TAG: RcStr = rcstr!("next-page-data");

#[turbo_tasks::value]
pub struct PageSsrEntryModule {
    pub ssr_module: ResolvedVc<Box<dyn Module>>,
    pub app_module: Option<ResolvedVc<Box<dyn Module>>>,
    pub document_module: Option<ResolvedVc<Box<dyn Module>>>,
}

#[turbo_tasks::function]
pub async fn create_page_ssr_entry_module(
    pathname: RcStr,
    kind: PagesEntryKind,
    project_root: FileSystemPath,
    ssr_module_context: Vc<Box<dyn AssetContext>>,
    source: Vc<Box<dyn Source>>,
    next_original_name: RcStr,
    pages_structure: Vc<PagesStructure>,
    next_config: Vc<NextConfig>,
    runtime: NextRuntime,
) -> Result<Vc<PageSsrEntryModule>> {
    let definition_page = next_original_name;
    let definition_pathname = pathname;
    let reference_type = kind.reference_type();

    // For PagesData the source has a `?server-data` query parameter to avoid conflicts with the
    // Page module. We need to copy that to all the modules we create. This must be read before
    // `source` is shadowed by the template source below.
    let source_query = source.ident().await?.query.clone();

    let ssr_module = ssr_module_context
        .process(source, reference_type.clone())
        .module()
        .to_resolved()
        .await?;

    let is_page = kind.is_page();
    let template_file = if is_page {
        // Load the Page entry file.
        match runtime {
            NextRuntime::NodeJs => "pages.js",
            NextRuntime::Edge => "edge-ssr.js",
        }
    } else {
        // Load the Pages API entry file.
        match runtime {
            NextRuntime::NodeJs => "pages-api.js",
            NextRuntime::Edge => "pages-edge-api.js",
        }
    };

    let inner = rcstr!("INNER_PAGE");
    let inner_document = rcstr!("INNER_DOCUMENT");
    let inner_app = rcstr!("INNER_APP");
    let inner_error = rcstr!("INNER_ERROR");
    let inner_error_500 = rcstr!("INNER_500");

    let mut replacements = vec![
        ("VAR_DEFINITION_PATHNAME", &*definition_pathname),
        ("VAR_USERLAND", &*inner),
    ];

    if !(is_page && runtime == NextRuntime::Edge) {
        replacements.push(("VAR_DEFINITION_PAGE", &*definition_page));
    }
    if is_page {
        replacements.push(("VAR_MODULE_DOCUMENT", &*inner_document));
        replacements.push(("VAR_MODULE_APP", &*inner_app));
        if is_page && runtime == NextRuntime::Edge {
            replacements.push(("VAR_MODULE_GLOBAL_ERROR", &*inner_error));
        }
    }

    let pages_structure_ref = pages_structure.await?;
    let mut cache_handler_inner_assets = fxindexmap! {};
    let mut cache_handler_imports = String::new();
    let mut cache_handler_registration = String::new();
    let mut incremental_cache_handler_import = None;

    if runtime == NextRuntime::Edge {
        if is_page {
            let cache_handlers = next_config.cache_handlers_map().owned().await?;
            for (index, (kind, handler_path)) in cache_handlers.iter().enumerate() {
                let cache_handler_inner: RcStr = format!("INNER_CACHE_HANDLER_{index}").into();
                let cache_handler_var = format!("cacheHandler{index}");
                cache_handler_imports.push_str(&format!(
                    "import {cache_handler_var} from {};\n",
                    serde_json::to_string(&*cache_handler_inner)?
                ));
                cache_handler_registration.push_str(&format!(
                    "  cacheHandlers.setCacheHandler({}, {cache_handler_var});\n",
                    serde_json::to_string(kind.as_str())?
                ));

                let cache_handler_module = ssr_module_context
                    .process(
                        Vc::upcast(FileSource::new(project_root.join(handler_path)?)),
                        ReferenceType::Undefined,
                    )
                    .module()
                    .to_resolved()
                    .await?;
                cache_handler_inner_assets.insert(cache_handler_inner, cache_handler_module);
            }
        }

        for cache_handler_path in next_config
            .cache_handler(project_root.clone())
            .await?
            .into_iter()
        {
            let cache_handler_inner = rcstr!("INNER_INCREMENTAL_CACHE_HANDLER");
            incremental_cache_handler_import = Some(cache_handler_inner.clone());
            let cache_handler_module = ssr_module_context
                .process(
                    Vc::upcast(FileSource::new(cache_handler_path.clone())),
                    ReferenceType::Undefined,
                )
                .module()
                .to_resolved()
                .await?;
            cache_handler_inner_assets.insert(cache_handler_inner, cache_handler_module);
        }
    }

    let (injections, imports) = if is_page && runtime == NextRuntime::Edge {
        let injections = vec![
            (
                "pageRouteModuleOptions",
                serde_json::to_string(&get_route_module_options(
                    definition_page.clone(),
                    definition_pathname.clone(),
                ))?,
            ),
            (
                "errorRouteModuleOptions",
                serde_json::to_string(&get_route_module_options(
                    rcstr!("/_error"),
                    rcstr!("/_error"),
                ))?,
            ),
            (
                "user500RouteModuleOptions",
                serde_json::to_string(&get_route_module_options(rcstr!("/500"), rcstr!("/500")))?,
            ),
            ("cacheHandlerImports", cache_handler_imports),
            ("cacheHandlerRegistration", cache_handler_registration),
        ];
        let imports = vec![
            ("incrementalCacheHandler", incremental_cache_handler_import),
            (
                "userland500Page",
                pages_structure_ref
                    .error_500
                    .map(|_| inner_error_500.clone()),
            ),
        ];
        (injections, imports)
    } else if runtime == NextRuntime::Edge {
        (
            vec![],
            vec![("incrementalCacheHandler", incremental_cache_handler_import)],
        )
    } else {
        (vec![], vec![])
    };

    // Load the file from the next.js codebase.
    let mut source = load_next_js_template(
        template_file,
        project_root.clone(),
        next_config,
        replacements,
        injections.iter().map(|(k, v)| (*k, &**v)),
        imports
            .iter()
            .map(|(k, v)| (*k, v.as_ref().map(|value| value.as_str()))),
    )
    .await?;

    // When we're building the instrumentation page (only when the
    // instrumentation file conflicts with a page also labeled
    // /instrumentation) hoist the `register` method.
    if is_page
        && (definition_page == "/instrumentation" || definition_page == "/src/instrumentation")
    {
        let file = &*file_content_rope(source.content().file_content()).await?;

        let mut result = RopeBuilder::default();
        result += file;

        writeln!(
            result,
            r#"export const register = hoist(userland, "register")"#
        )?;

        let file = File::from(result.build());

        source = Vc::upcast(VirtualSource::new_with_ident(
            source.ident(),
            AssetContent::file(FileContent::Content(file).cell()),
        ));
    }

    let mut inner_assets = fxindexmap! {
        inner => ssr_module,
    };
    inner_assets.extend(cache_handler_inner_assets);

    let (app_module, document_module) = if is_page {
        // We process the document and app modules in the same context and reference type.
        let document_module = process_global_item(
            *pages_structure_ref.document,
            reference_type.clone(),
            source_query.clone(),
            ssr_module_context,
        )
        .to_resolved()
        .await?;
        let app_module = process_global_item(
            *pages_structure_ref.app,
            reference_type.clone(),
            source_query.clone(),
            ssr_module_context,
        )
        .to_resolved()
        .await?;
        inner_assets.insert(inner_document, document_module);
        inner_assets.insert(inner_app, app_module);

        if is_page && runtime == NextRuntime::Edge {
            inner_assets.insert(
                inner_error,
                process_global_item(
                    *pages_structure_ref.error,
                    reference_type.clone(),
                    source_query.clone(),
                    ssr_module_context,
                )
                .to_resolved()
                .await?,
            );

            if let Some(error_500) = pages_structure_ref.error_500 {
                inner_assets.insert(
                    inner_error_500,
                    process_global_item(
                        *error_500,
                        reference_type.clone(),
                        source_query.clone(),
                        ssr_module_context,
                    )
                    .to_resolved()
                    .await?,
                );
            }
        }
        (Some(app_module), Some(document_module))
    } else {
        (None, None)
    };

    let mut ssr_module = ssr_module_context
        .process(
            source,
            ReferenceType::Internal(ResolvedVc::cell(inner_assets.into())),
        )
        .module();

    if matches!(runtime, NextRuntime::Edge) {
        ssr_module = wrap_edge_entry(
            ssr_module_context,
            project_root,
            next_config,
            ssr_module,
            pages_function_name(&definition_page).into(),
        );
    }

    Ok(PageSsrEntryModule {
        ssr_module: ssr_module.to_resolved().await?,
        app_module,
        document_module,
    }
    .cell())
}

#[turbo_tasks::function]
async fn process_global_item(
    item: Vc<PagesStructureItem>,
    reference_type: ReferenceType,
    source_query: RcStr,
    module_context: Vc<Box<dyn AssetContext>>,
) -> Result<Vc<Box<dyn Module>>> {
    let source = Vc::upcast(FileSource::new_with_query(
        item.file_path().owned().await?,
        source_query,
    ));
    Ok(module_context.process(source, reference_type).module())
}

#[derive(Serialize)]
struct PartialRouteModuleOptions {
    definition: RouteDefinition,
}

#[derive(Serialize)]
struct RouteDefinition {
    kind: RcStr,
    bundle_path: RcStr,
    filename: RcStr,
    /// Describes the pathname including all internal modifiers such as
    /// intercepting routes, parallel routes and route/page suffixes that are
    /// not part of the pathname.
    page: RcStr,

    /// The pathname (including dynamic placeholders) for a route to resolve.
    pathname: RcStr,
}

fn get_route_module_options(page: RcStr, pathname: RcStr) -> PartialRouteModuleOptions {
    PartialRouteModuleOptions {
        definition: RouteDefinition {
            kind: rcstr!("PAGES"),
            page,
            pathname,
            // The following aren't used in production.
            bundle_path: rcstr!(""),
            filename: rcstr!(""),
        },
    }
}
