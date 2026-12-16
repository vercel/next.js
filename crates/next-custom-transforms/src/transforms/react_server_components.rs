use std::{
    fmt::{self, Display},
    iter::FromIterator,
    path::PathBuf,
    rc::Rc,
    sync::{Arc, LazyLock},
};

use regex::Regex;
use rustc_hash::FxHashMap;
use serde::Deserialize;

fn build_page_extensions_regex(page_extensions: &[String]) -> String {
    if page_extensions.is_empty() {
        "(ts|js)x?".to_string()
    } else {
        let escaped: Vec<String> = page_extensions
            .iter()
            .map(|ext| regex::escape(ext))
            .collect();
        format!("({})", escaped.join("|"))
    }
}
use swc_core::{
    atoms::{Atom, Wtf8Atom, atom},
    common::{
        DUMMY_SP, FileName, Span, Spanned,
        comments::{Comment, CommentKind, Comments},
        errors::HANDLER,
        util::take::Take,
    },
    ecma::{
        ast::*,
        utils::{ExprFactory, prepend_stmts, prop_name_eq, quote_ident, quote_str},
        visit::{
            Visit, VisitMut, VisitMutWith, VisitWith, noop_visit_mut_type, noop_visit_type,
            visit_mut_pass,
        },
    },
};

use super::{cjs_finder::contains_cjs, import_analyzer::ImportMap};
use crate::FxIndexMap;

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum Config {
    All(bool),
    WithOptions(Options),
}

impl Config {
    pub fn truthy(&self) -> bool {
        match self {
            Config::All(b) => *b,
            Config::WithOptions(_) => true,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    pub is_react_server_layer: bool,
    pub cache_components_enabled: bool,
    pub use_cache_enabled: bool,
    #[serde(default)]
    pub taint_enabled: bool,
    #[serde(default)]
    pub page_extensions: Vec<String>,
    /// Whether the module is compiled for the App Router rather than the Pages Router.
    #[serde(default)]
    pub is_app_router: bool,
}

/// A visitor that transforms given module to use module proxy if it's a React
/// server component.
/// **NOTE** Turbopack uses ClientDirectiveTransformer for the
/// same purpose, so does not run this transform.
struct ReactServerComponents<C: Comments> {
    is_react_server_layer: bool,
    cache_components_enabled: bool,
    use_cache_enabled: bool,
    taint_enabled: bool,
    filepath: String,
    app_dir: Option<PathBuf>,
    comments: C,
    page_extensions: Vec<String>,
    is_app_router: bool,
}

#[derive(Clone, Debug)]
struct ModuleImports {
    source: (Wtf8Atom, Span),
    specifiers: Vec<(Atom, Span)>,
}

#[allow(clippy::enum_variant_names)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ModuleDirective {
    UseClient,
    UseServer,
    UseCache,
}

enum RSCErrorKind {
    UseClientWithUseServer(Span),
    UseClientWithUseCache(Span),
    NextRscErrServerImport((String, Span)),
    NextRscErrClientImport {
        source: String,
        span: Span,
        is_app_router: bool,
    },
    NextRscErrClientDirective(Span),
    NextRscErrReactApi((String, Span)),
    NextRscErrErrorFileServerComponent(Span),
    NextRscErrClientMetadataExport((String, Span)),
    NextRscErrConflictMetadataExport((Span, Span)),
    NextRscErrInvalidApi((String, Span)),
    NextRscErrDeprecatedApi((String, String, Span)),
    NextSsrDynamicFalseNotAllowed(Span),
    NextRscErrIncompatibleRouteSegmentConfig(Span, String, NextConfigProperty),
    NextRscErrRequiresRouteSegmentConfig(Span, String, NextConfigProperty),
    /// A route segment config is bound by a destructuring pattern, so the
    /// build-time readings of it cannot see which name is exported.
    NextRscErrDestructuredRouteSegmentConfig(String, Span),
    NextRscErrTaintWithoutConfig((String, Span)),
}

#[derive(Clone, Debug, Copy)]
enum NextConfigProperty {
    CacheComponents,
    UseCache,
}

impl Display for NextConfigProperty {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            NextConfigProperty::CacheComponents => write!(f, "cacheComponents"),
            NextConfigProperty::UseCache => write!(f, "experimental.useCache"),
        }
    }
}

enum InvalidExportKind {
    General,
    Metadata,
    RouteSegmentConfig(NextConfigProperty),
    RequiresRouteSegmentConfig(NextConfigProperty),
}

impl<C: Comments> VisitMut for ReactServerComponents<C> {
    noop_visit_mut_type!();

    fn visit_mut_module(&mut self, module: &mut Module) {
        // Run the validator first to assert, collect directives and imports.
        let mut validator = ReactServerComponentValidator::new(
            self.is_react_server_layer,
            self.cache_components_enabled,
            self.use_cache_enabled,
            self.taint_enabled,
            self.filepath.clone(),
            self.app_dir.clone(),
            self.page_extensions.clone(),
            self.is_app_router,
        );

        module.visit_with(&mut validator);

        let is_client_entry = validator.module_directive == Some(ModuleDirective::UseClient);
        let export_names = validator.export_names;

        self.remove_top_level_directive(module);

        let is_cjs = contains_cjs(module);

        if self.is_react_server_layer {
            if is_client_entry {
                self.to_module_ref(module, is_cjs, &export_names);
                return;
            }
        } else if is_client_entry {
            self.prepend_comment_node(module, is_cjs, &export_names);
        }
        module.visit_mut_children_with(self)
    }
}

impl<C: Comments> ReactServerComponents<C> {
    /// removes specific directive from the AST.
    fn remove_top_level_directive(&mut self, module: &mut Module) {
        module.body.retain(|item| {
            if let ModuleItem::Stmt(stmt) = item
                && let Some(expr_stmt) = stmt.as_expr()
                && let Expr::Lit(Lit::Str(Str { value, .. })) = &*expr_stmt.expr
                && &**value == "use client"
            {
                // Remove the directive.
                return false;
            }
            true
        });
    }

    // Convert the client module to the module reference code and add a special
    // comment to the top of the file.
    fn to_module_ref(&self, module: &mut Module, is_cjs: bool, export_names: &[Atom]) {
        // Clear all the statements and module declarations.
        module.body.clear();

        let proxy_ident = quote_ident!("createProxy");
        let filepath = quote_str!(&*self.filepath);

        prepend_stmts(
            &mut module.body,
            vec![
                ModuleItem::Stmt(Stmt::Decl(Decl::Var(Box::new(VarDecl {
                    span: DUMMY_SP,
                    kind: VarDeclKind::Const,
                    decls: vec![VarDeclarator {
                        span: DUMMY_SP,
                        name: Pat::Object(ObjectPat {
                            span: DUMMY_SP,
                            props: vec![ObjectPatProp::Assign(AssignPatProp {
                                span: DUMMY_SP,
                                key: proxy_ident.into(),
                                value: None,
                            })],
                            optional: false,
                            type_ann: None,
                        }),
                        init: Some(Box::new(Expr::Call(CallExpr {
                            span: DUMMY_SP,
                            callee: quote_ident!("require").as_callee(),
                            args: vec![quote_str!("private-next-rsc-mod-ref-proxy").as_arg()],
                            ..Default::default()
                        }))),
                        definite: false,
                    }],
                    ..Default::default()
                })))),
                ModuleItem::Stmt(Stmt::Expr(ExprStmt {
                    span: DUMMY_SP,
                    expr: Box::new(Expr::Assign(AssignExpr {
                        span: DUMMY_SP,
                        left: MemberExpr {
                            span: DUMMY_SP,
                            obj: Box::new(Expr::Ident(quote_ident!("module").into())),
                            prop: MemberProp::Ident(quote_ident!("exports")),
                        }
                        .into(),
                        op: op!("="),
                        right: Box::new(Expr::Call(CallExpr {
                            span: DUMMY_SP,
                            callee: quote_ident!("createProxy").as_callee(),
                            args: vec![filepath.as_arg()],
                            ..Default::default()
                        })),
                    })),
                })),
            ]
            .into_iter(),
        );

        self.prepend_comment_node(module, is_cjs, export_names);
    }

    fn prepend_comment_node(&self, module: &Module, is_cjs: bool, export_names: &[Atom]) {
        // Prepend a special comment to the top of the file that contains
        // module export names and the detected module type.
        self.comments.add_leading(
            module.span.lo,
            Comment {
                span: DUMMY_SP,
                kind: CommentKind::Block,
                text: format!(
                    " __next_internal_client_entry_do_not_use__ {} {} ",
                    join_atoms(export_names),
                    if is_cjs { "cjs" } else { "auto" }
                )
                .into(),
            },
        );
    }
}

fn join_atoms(atoms: &[Atom]) -> String {
    atoms
        .iter()
        .map(|atom| atom.as_ref())
        .collect::<Vec<_>>()
        .join(",")
}

/// Returns whether `filepath` is a file inside `app_dir`.
///
/// The App Router file conventions are matched by filename. The same filenames
/// are also valid Pages Router routes, where the conventions do not apply.
/// `pages/sitemap.js` is an ordinary page, not a sitemap. Gate App Router
/// checks on this function to keep them out of the Pages Router.
fn is_in_app_dir(app_dir: &Option<PathBuf>, filepath: &str) -> bool {
    let Some(app_dir) = app_dir.as_ref().and_then(|app_dir| app_dir.to_str()) else {
        return false;
    };

    // The rest of the path must start with a separator. A plain prefix match
    // would also accept a sibling directory such as `apparel` for `app`.
    filepath
        .strip_prefix(app_dir.trim_end_matches(['/', '\\']))
        .is_some_and(|rest| rest.starts_with(['/', '\\']))
}

/// Route segment config exports. Their values are read from the module's
/// exports at build time, so they must be bound by a single identifier:
/// a destructuring pattern hides the exported name from the build-time
/// analyzers while the runtime still reads the value.
const ROUTE_SEGMENT_CONFIG_EXPORTS: &[&str] = &[
    "config",
    "dynamic",
    "dynamicParams",
    "ensureStatic",
    "experimental_ppr",
    "fetchCache",
    "instant",
    "maxDuration",
    "prefetch",
    "preferredRegion",
    "revalidate",
    "runtime",
    "unstable_dynamicStaleTime",
];

fn is_route_segment_config(name: &str) -> bool {
    ROUTE_SEGMENT_CONFIG_EXPORTS.contains(&name)
}

/// Collects the names bound by a destructuring pattern, in source order.
/// Property keys are not bindings, so `{ dynamic: local }` contributes `local`
/// while `{ dynamic }` contributes `dynamic`.
fn collect_destructured_bindings(pat: &Pat, found: &mut Vec<(Atom, Span)>) {
    match pat {
        Pat::Ident(ident) => found.push((ident.sym.clone(), ident.span)),
        Pat::Array(array) => {
            for element in array.elems.iter().flatten() {
                collect_destructured_bindings(element, found);
            }
        }
        Pat::Object(object) => {
            for prop in &object.props {
                match prop {
                    ObjectPatProp::KeyValue(key_value) => {
                        collect_destructured_bindings(&key_value.value, found)
                    }
                    ObjectPatProp::Assign(assign) => {
                        found.push((assign.key.sym.clone(), assign.key.span))
                    }
                    ObjectPatProp::Rest(rest) => collect_destructured_bindings(&rest.arg, found),
                }
            }
        }
        Pat::Rest(rest) => collect_destructured_bindings(&rest.arg, found),
        Pat::Assign(assign) => collect_destructured_bindings(&assign.left, found),
        _ => {}
    }
}

/// Consolidated place to parse, generate error messages for the RSC parsing
/// errors.
fn report_error(filepath: &str, error_kind: RSCErrorKind) {
    let (msg, spans) = match error_kind {
        RSCErrorKind::UseClientWithUseServer(span) => (
            "It's not possible to have both \"use client\" and \"use server\" directives in the \
             same file."
                .to_string(),
            vec![span],
        ),
        RSCErrorKind::UseClientWithUseCache(span) => (
            "It's not possible to have both \"use client\" and \"use cache\" directives in the \
             same file."
                .to_string(),
            vec![span],
        ),
        RSCErrorKind::NextRscErrClientDirective(span) => (
            "The \"use client\" directive must be placed before other expressions. Move it to \
             the top of the file to resolve this issue."
                .to_string(),
            vec![span],
        ),
        RSCErrorKind::NextRscErrServerImport((source, span)) => {
            let msg = match source.as_str() {
                // If importing "react-dom/server", we should show a different error.
                "react-dom/server" => "You're importing a component that imports react-dom/server. To fix it, render or return the content directly as a Server Component instead for perf and security.\nLearn more: https://nextjs.org/docs/app/building-your-application/rendering".to_string(),
                // If importing "next/router", we should tell them to use "next/navigation".
                "next/router" => "You have a Server Component that imports next/router. Use next/navigation instead.\nLearn more: https://nextjs.org/docs/app/api-reference/functions/use-router".to_string(),
                _ => format!("You're importing a component that imports {source}. It only works in a Client Component but none of its parents are marked with \"use client\", so they're Server Components by default.\nLearn more: https://nextjs.org/docs/app/building-your-application/rendering")
            };

            (msg, vec![span])
        }
        RSCErrorKind::NextRscErrClientImport {
            source,
            span,
            is_app_router,
        } => {
            let msg = if !is_app_router {
                format!("You're importing a module that depends on \"{source}\". This API is only available in Server Components in the App Router, but you are using it in the Pages Router.\nLearn more: https://nextjs.org/docs/app/building-your-application/rendering/server-components\n\n")
            } else {
                format!("You're importing a module that depends on \"{source}\" into a React Client Component module. This API is only available in Server Components but one of its parents is marked with \"use client\", so this module is also a Client Component.\nLearn more: https://nextjs.org/docs/app/building-your-application/rendering\n\n")
            };
            (msg, vec![span])
        }
        RSCErrorKind::NextRscErrReactApi((source, span)) => {
            let msg = if source == "Component" {
                "You’re importing a class component. It only works in a Client Component but none of its parents are marked with \"use client\", so they're Server Components by default.\nLearn more: https://nextjs.org/docs/app/building-your-application/rendering/client-components\n\n".to_string()
            } else {
                format!("You're importing a module that depends on `{source}` into a React Server Component module. This API is only available in Client Components. To fix, mark the file (or its parent) with the `\"use client\"` directive.\nLearn more: https://nextjs.org/docs/app/api-reference/directives/use-client\n\n")
            };

            (msg, vec![span])
        },
        RSCErrorKind::NextRscErrErrorFileServerComponent(span) => {
            (
                format!("{filepath} must be a Client Component. Add the \"use client\" directive the top of the file to resolve this issue.\nLearn more: https://nextjs.org/docs/app/api-reference/directives/use-client\n\n"),
                vec![span]
            )
        },
        RSCErrorKind::NextRscErrClientMetadataExport((source, span)) => {
            (format!("You are attempting to export \"{source}\" from a component marked with \"use client\", which is disallowed. \"{source}\" must be resolved on the server before the page component is rendered. Keep your page as a Server Component and move Client Component logic to a separate file. Read more: https://nextjs.org/docs/app/api-reference/functions/generate-metadata#why-generatemetadata-is-server-component-only\n\n"), vec![span])
        },
        RSCErrorKind::NextRscErrConflictMetadataExport((span1, span2)) => (
            "\"metadata\" and \"generateMetadata\" cannot be exported at the same time, please keep one of them. Read more: https://nextjs.org/docs/app/api-reference/file-conventions/metadata\n\n".to_string(),
            vec![span1, span2]
        ),
        RSCErrorKind::NextRscErrInvalidApi((source, span)) => (
            format!("\"{source}\" is not supported in app/. Read more: https://nextjs.org/docs/app/building-your-application/data-fetching\n\n"), vec![span]
        ),
        RSCErrorKind::NextRscErrDeprecatedApi((source, item, span)) => match (&*source, &*item) {
            ("next/server", "ImageResponse") => (
                "ImageResponse moved from \"next/server\" to \"next/og\" since Next.js 14, please \
                 import from \"next/og\" instead"
                    .to_string(),
                vec![span],
            ),
            _ => (format!("\"{source}\" is deprecated."), vec![span]),
        },
        RSCErrorKind::NextSsrDynamicFalseNotAllowed(span) => (
            "`ssr: false` is not allowed with `next/dynamic` in Server Components. Please move it into a Client Component."
                .to_string(),
            vec![span],
        ),
        RSCErrorKind::NextRscErrIncompatibleRouteSegmentConfig(span, segment, property) => {
            let documentation = match property {
                NextConfigProperty::CacheComponents => " Read more: https://nextjs.org/docs/app/guides/migrating-to-cache-components",
                NextConfigProperty::UseCache => "",
            };
            (
                format!("Route segment config \"{segment}\" is not compatible with `nextConfig.{property}`. Please remove it.{documentation}"),
                vec![span],
            )
        },
        RSCErrorKind::NextRscErrRequiresRouteSegmentConfig(span, segment, property) => (
            format!("Route segment config \"{segment}\" requires `nextConfig.{property}` to be enabled."),
            vec![span],
        ),
        RSCErrorKind::NextRscErrDestructuredRouteSegmentConfig(segment, span) => (
            format!(
                "Route segment config \"{segment}\" cannot be destructured. Use `export const {segment} = ...` instead."
            ),
            vec![span],
        ),
        RSCErrorKind::NextRscErrTaintWithoutConfig((api_name, span)) => (
            format!(
                "You're importing `{api_name}` from React which requires `experimental.taint: true` in your Next.js config. Learn more: https://nextjs.org/docs/app/api-reference/config/next-config-js/taint"
            ),
            vec![span],
        ),
    };

    HANDLER.with(|handler| handler.struct_span_err(spans, msg.as_str()).emit())
}

/// Collects module directive, imports, and exports from top-level statements
fn collect_module_info(
    filepath: &str,
    module: &Module,
) -> (Option<ModuleDirective>, Vec<ModuleImports>, Vec<Atom>) {
    let mut imports: Vec<ModuleImports> = vec![];
    let mut finished_directives = false;
    let mut is_client_entry = false;
    let mut is_action_file = false;
    let mut is_cache_file = false;

    let mut export_names = vec![];

    let _ = &module.body.iter().for_each(|item| {
        match item {
            ModuleItem::Stmt(stmt) => {
                if !stmt.is_expr() {
                    // Not an expression.
                    finished_directives = true;
                }

                match stmt.as_expr() {
                    Some(expr_stmt) => {
                        match &*expr_stmt.expr {
                            Expr::Lit(Lit::Str(Str { value, .. })) => {
                                if &**value == "use client" {
                                    if !finished_directives {
                                        is_client_entry = true;

                                        if is_action_file {
                                            report_error(
                                                filepath,
                                                RSCErrorKind::UseClientWithUseServer(
                                                    expr_stmt.span,
                                                ),
                                            );
                                        } else if is_cache_file {
                                            report_error(
                                                filepath,
                                                RSCErrorKind::UseClientWithUseCache(expr_stmt.span),
                                            );
                                        }
                                    } else {
                                        report_error(
                                            filepath,
                                            RSCErrorKind::NextRscErrClientDirective(expr_stmt.span),
                                        );
                                    }
                                } else if &**value == "use server" && !finished_directives {
                                    is_action_file = true;

                                    if is_client_entry {
                                        report_error(
                                            filepath,
                                            RSCErrorKind::UseClientWithUseServer(expr_stmt.span),
                                        );
                                    }
                                } else if (&**value == "use cache"
                                    || value.starts_with("use cache: "))
                                    && !finished_directives
                                {
                                    is_cache_file = true;

                                    if is_client_entry {
                                        report_error(
                                            filepath,
                                            RSCErrorKind::UseClientWithUseCache(expr_stmt.span),
                                        );
                                    }
                                }
                            }
                            // Match `ParenthesisExpression` which is some formatting tools
                            // usually do: ('use client'). In these case we need to throw
                            // an exception because they are not valid directives.
                            Expr::Paren(ParenExpr { expr, .. }) => {
                                finished_directives = true;
                                if let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr
                                    && &**value == "use client"
                                {
                                    report_error(
                                        filepath,
                                        RSCErrorKind::NextRscErrClientDirective(expr_stmt.span),
                                    );
                                }
                            }
                            _ => {
                                // Other expression types.
                                finished_directives = true;
                            }
                        }
                    }
                    None => {
                        // Not an expression.
                        finished_directives = true;
                    }
                }
            }
            ModuleItem::ModuleDecl(ModuleDecl::Import(
                import @ ImportDecl {
                    type_only: false, ..
                },
            )) => {
                let source = import.src.value.clone();
                let specifiers = import
                    .specifiers
                    .iter()
                    .filter(|specifier| {
                        !matches!(
                            specifier,
                            ImportSpecifier::Named(ImportNamedSpecifier {
                                is_type_only: true,
                                ..
                            })
                        )
                    })
                    .map(|specifier| match specifier {
                        ImportSpecifier::Named(named) => match &named.imported {
                            Some(imported) => (imported.atom().into_owned(), imported.span()),
                            None => (named.local.to_id().0, named.local.span),
                        },
                        ImportSpecifier::Default(d) => (atom!(""), d.span),
                        ImportSpecifier::Namespace(n) => (atom!("*"), n.span),
                    })
                    .collect();

                imports.push(ModuleImports {
                    source: (source, import.span),
                    specifiers,
                });

                finished_directives = true;
            }
            // Collect all export names.
            ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(e)) => {
                for specifier in &e.specifiers {
                    export_names.push(match specifier {
                        ExportSpecifier::Default(_) => atom!("default"),
                        ExportSpecifier::Namespace(_) => atom!("*"),
                        ExportSpecifier::Named(named) => named
                            .exported
                            .as_ref()
                            .unwrap_or(&named.orig)
                            .atom()
                            .into_owned(),
                    })
                }
                finished_directives = true;
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl { decl, .. })) => {
                match decl {
                    Decl::Class(ClassDecl { ident, .. }) => {
                        export_names.push(ident.sym.clone());
                    }
                    Decl::Fn(FnDecl { ident, .. }) => {
                        export_names.push(ident.sym.clone());
                    }
                    Decl::Var(var) => {
                        for decl in &var.decls {
                            if let Pat::Ident(ident) = &decl.name {
                                export_names.push(ident.id.sym.clone());
                            }
                        }
                    }
                    _ => {}
                }
                finished_directives = true;
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(ExportDefaultDecl { .. })) => {
                export_names.push(atom!("default"));
                finished_directives = true;
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(ExportDefaultExpr { .. })) => {
                export_names.push(atom!("default"));
                finished_directives = true;
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportAll(_)) => {
                export_names.push(atom!("*"));
            }
            _ => {
                finished_directives = true;
            }
        }
    });

    let directive = if is_client_entry {
        Some(ModuleDirective::UseClient)
    } else if is_action_file {
        Some(ModuleDirective::UseServer)
    } else if is_cache_file {
        Some(ModuleDirective::UseCache)
    } else {
        None
    };

    (directive, imports, export_names)
}

/// A visitor to assert given module file is a valid React server component.
struct ReactServerComponentValidator {
    is_react_server_layer: bool,
    cache_components_enabled: bool,
    use_cache_enabled: bool,
    taint_enabled: bool,
    filepath: String,
    app_dir: Option<PathBuf>,
    invalid_server_imports: Vec<Wtf8Atom>,
    invalid_server_lib_apis_mapping: FxHashMap<Wtf8Atom, Vec<&'static str>>,
    deprecated_apis_mapping: FxHashMap<Wtf8Atom, Vec<&'static str>>,
    invalid_client_imports: Vec<Wtf8Atom>,
    invalid_client_lib_apis_mapping: FxHashMap<Wtf8Atom, Vec<&'static str>>,
    /// React taint APIs that require `experimental.taint` config
    react_taint_apis: Vec<&'static str>,
    pub module_directive: Option<ModuleDirective>,
    pub export_names: Vec<Atom>,
    imports: ImportMap,
    page_extensions: Vec<String>,
    is_app_router: bool,
}

impl ReactServerComponentValidator {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        is_react_server_layer: bool,
        cache_components_enabled: bool,
        use_cache_enabled: bool,
        taint_enabled: bool,
        filename: String,
        app_dir: Option<PathBuf>,
        page_extensions: Vec<String>,
        is_app_router: bool,
    ) -> Self {
        Self {
            is_react_server_layer,
            cache_components_enabled,
            use_cache_enabled,
            taint_enabled,
            filepath: filename,
            app_dir,
            module_directive: None,
            export_names: vec![],
            // react -> [apis]
            // react-dom -> [apis]
            // next/navigation -> [apis]
            invalid_server_lib_apis_mapping: FxHashMap::from_iter([
                (
                    atom!("react").into(),
                    vec![
                        "Component",
                        "createContext",
                        "createFactory",
                        "PureComponent",
                        "useDeferredValue",
                        "useEffect",
                        "useEffectEvent",
                        "useImperativeHandle",
                        "useInsertionEffect",
                        "useLayoutEffect",
                        "useReducer",
                        "useRef",
                        "useState",
                        "useSyncExternalStore",
                        "useTransition",
                        "useOptimistic",
                        "useActionState",
                        "experimental_useOptimistic",
                    ],
                ),
                (
                    atom!("react-dom").into(),
                    vec![
                        "flushSync",
                        "unstable_batchedUpdates",
                        "useFormStatus",
                        "useFormState",
                    ],
                ),
                (atom!("next/error").into(), vec!["catchError"]),
                (
                    atom!("next/navigation").into(),
                    vec![
                        "useSearchParams",
                        "usePathname",
                        "useSelectedLayoutSegment",
                        "useSelectedLayoutSegments",
                        "useParams",
                        "useRouter",
                        "useServerInsertedHTML",
                        "ServerInsertedHTMLContext",
                        "unstable_isUnrecognizedActionError",
                    ],
                ),
                (atom!("next/link").into(), vec!["useLinkStatus"]),
            ]),
            deprecated_apis_mapping: FxHashMap::from_iter([(
                atom!("next/server").into(),
                vec!["ImageResponse"],
            )]),

            invalid_server_imports: vec![
                atom!("client-only").into(),
                atom!("react-dom/client").into(),
                atom!("react-dom/server").into(),
                atom!("next/router").into(),
            ],

            invalid_client_imports: vec![
                atom!("server-only").into(),
                atom!("next/headers").into(),
                atom!("next/root-params").into(),
            ],

            invalid_client_lib_apis_mapping: FxHashMap::from_iter([
                (atom!("next/server").into(), vec!["after"]),
                (
                    atom!("next/cache").into(),
                    vec![
                        "revalidatePath",
                        "revalidateTag",
                        // "unstable_cache", // useless in client, but doesn't technically error
                        "cacheLife",
                        "unstable_cacheLife",
                        "cacheTag",
                        "unstable_cacheTag",
                        "navigation",
                        "prefetch",
                        // "unstable_noStore" // no-op in client, but allowed for legacy reasons
                    ],
                ),
            ]),
            react_taint_apis: vec![
                "experimental_taintObjectReference",
                "experimental_taintUniqueValue",
            ],
            imports: ImportMap::default(),
            page_extensions,
            is_app_router,
        }
    }

    fn is_from_node_modules(&self, filepath: &str) -> bool {
        static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"node_modules[\\/]").unwrap());
        RE.is_match(filepath)
    }

    fn is_callee_next_dynamic(&self, callee: &Callee) -> bool {
        match callee {
            Callee::Expr(expr) => self.imports.is_import(expr, "next/dynamic", "default"),
            _ => false,
        }
    }

    // Asserts the server lib apis
    // e.g.
    // assert_invalid_server_lib_apis("react", import)
    // assert_invalid_server_lib_apis("react-dom", import)
    fn assert_invalid_server_lib_apis(&self, import_source: &Wtf8Atom, import: &ModuleImports) {
        let deprecated_apis = self.deprecated_apis_mapping.get(import_source);
        if let Some(deprecated_apis) = deprecated_apis {
            for specifier in &import.specifiers {
                if deprecated_apis.contains(&specifier.0.as_str()) {
                    report_error(
                        &self.filepath,
                        RSCErrorKind::NextRscErrDeprecatedApi((
                            import_source.to_string_lossy().into_owned(),
                            specifier.0.to_string(),
                            specifier.1,
                        )),
                    );
                }
            }
        }

        let invalid_apis = self.invalid_server_lib_apis_mapping.get(import_source);
        if let Some(invalid_apis) = invalid_apis {
            for specifier in &import.specifiers {
                if invalid_apis.contains(&specifier.0.as_str()) {
                    report_error(
                        &self.filepath,
                        RSCErrorKind::NextRscErrReactApi((specifier.0.to_string(), specifier.1)),
                    );
                }
            }
        }
    }

    /// Check for React taint API imports when taint is not enabled
    fn assert_react_taint_apis(&self, imports: &[ModuleImports]) {
        // Skip check if taint is enabled or if file is from node_modules
        if self.taint_enabled || self.is_from_node_modules(&self.filepath) {
            return;
        }

        for import in imports {
            let source = &import.source.0;
            // Only check imports from 'react'
            if source.as_str() != Some("react") {
                continue;
            }

            for specifier in &import.specifiers {
                if self.react_taint_apis.contains(&specifier.0.as_str()) {
                    report_error(
                        &self.filepath,
                        RSCErrorKind::NextRscErrTaintWithoutConfig((
                            specifier.0.to_string(),
                            specifier.1,
                        )),
                    );
                }
            }
        }
    }

    fn assert_server_graph(&self, imports: &[ModuleImports], module: &Module) {
        // If the
        if self.is_from_node_modules(&self.filepath) {
            return;
        }
        for import in imports {
            let source = &import.source.0;
            if self.invalid_server_imports.contains(source) {
                report_error(
                    &self.filepath,
                    RSCErrorKind::NextRscErrServerImport((
                        source.to_string_lossy().into_owned(),
                        import.source.1,
                    )),
                );
            }

            self.assert_invalid_server_lib_apis(source, import);
        }

        self.assert_invalid_api(module, false);
        self.assert_server_filename(module);
    }

    fn assert_server_filename(&self, module: &Module) {
        if self.is_from_node_modules(&self.filepath) {
            return;
        }
        let ext_pattern = build_page_extensions_regex(&self.page_extensions);
        let re = Regex::new(&format!(r"[\\/]((global-)?error)\.{ext_pattern}$")).unwrap();

        let is_error_file = re.is_match(&self.filepath);

        if is_error_file && is_in_app_dir(&self.app_dir, &self.filepath) {
            let span = if let Some(first_item) = module.body.first() {
                first_item.span()
            } else {
                module.span
            };

            report_error(
                &self.filepath,
                RSCErrorKind::NextRscErrErrorFileServerComponent(span),
            );
        }
    }

    fn assert_client_graph(&self, imports: &[ModuleImports]) {
        if self.is_from_node_modules(&self.filepath) {
            return;
        }
        for import in imports {
            let source = &import.source.0;

            if self.invalid_client_imports.contains(source) {
                report_error(
                    &self.filepath,
                    RSCErrorKind::NextRscErrClientImport {
                        source: source.to_string_lossy().into_owned(),
                        span: import.source.1,
                        is_app_router: self.is_app_router,
                    },
                );
            }

            let invalid_apis = self.invalid_client_lib_apis_mapping.get(source);
            if let Some(invalid_apis) = invalid_apis {
                for specifier in &import.specifiers {
                    if invalid_apis.contains(&specifier.0.as_str()) {
                        report_error(
                            &self.filepath,
                            RSCErrorKind::NextRscErrClientImport {
                                source: specifier.0.to_string(),
                                span: specifier.1,
                                is_app_router: self.is_app_router,
                            },
                        );
                    }
                }
            }
        }
    }

    fn assert_invalid_api(&self, module: &Module, is_client_entry: bool) {
        if self.is_from_node_modules(&self.filepath) {
            return;
        }
        let ext_pattern = build_page_extensions_regex(&self.page_extensions);
        // Metadata convention files (e.g. `icon`, `opengraph-image`, `sitemap`)
        // compile to route handlers and accept the same route segment configs,
        // so they're subject to the same `cacheComponents`/`useCache`
        // restrictions as `page`/`layout`/`route` entries.
        let re = Regex::new(&format!(
            r"[\\/](page|layout|route|icon\d?|apple-icon\d?|opengraph-image\d?|twitter-image\d?|sitemap|robots|manifest)\.{ext_pattern}$",
        ))
        .unwrap();
        let is_app_entry =
            re.is_match(&self.filepath) && is_in_app_dir(&self.app_dir, &self.filepath);

        if is_app_entry {
            let mut possibly_invalid_exports: FxIndexMap<Atom, (InvalidExportKind, Span)> =
                FxIndexMap::default();

            let mut collect_possibly_invalid_exports =
                |export_name: &Atom, span: &Span| match &**export_name {
                    "getServerSideProps" | "getStaticProps" => {
                        possibly_invalid_exports
                            .insert(export_name.clone(), (InvalidExportKind::General, *span));
                    }
                    "generateMetadata" | "metadata" => {
                        possibly_invalid_exports
                            .insert(export_name.clone(), (InvalidExportKind::Metadata, *span));
                    }
                    "runtime" => {
                        if self.cache_components_enabled {
                            possibly_invalid_exports.insert(
                                export_name.clone(),
                                (
                                    InvalidExportKind::RouteSegmentConfig(
                                        NextConfigProperty::CacheComponents,
                                    ),
                                    *span,
                                ),
                            );
                        } else if self.use_cache_enabled {
                            possibly_invalid_exports.insert(
                                export_name.clone(),
                                (
                                    InvalidExportKind::RouteSegmentConfig(
                                        NextConfigProperty::UseCache,
                                    ),
                                    *span,
                                ),
                            );
                        }
                    }
                    "dynamicParams" | "dynamic" | "fetchCache" | "revalidate"
                    | "experimental_ppr"
                        if self.cache_components_enabled =>
                    {
                        possibly_invalid_exports.insert(
                            export_name.clone(),
                            (
                                InvalidExportKind::RouteSegmentConfig(
                                    NextConfigProperty::CacheComponents,
                                ),
                                *span,
                            ),
                        );
                    }
                    "instant" if !self.cache_components_enabled => {
                        possibly_invalid_exports.insert(
                            export_name.clone(),
                            (
                                InvalidExportKind::RequiresRouteSegmentConfig(
                                    NextConfigProperty::CacheComponents,
                                ),
                                *span,
                            ),
                        );
                    }
                    _ => (),
                };

            for export in &module.body {
                match export {
                    ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(export)) => {
                        for specifier in &export.specifiers {
                            if let ExportSpecifier::Named(named) = specifier {
                                collect_possibly_invalid_exports(&named.orig.atom(), &named.span);
                            }
                        }
                    }
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export)) => match &export.decl {
                        Decl::Fn(f) => {
                            collect_possibly_invalid_exports(&f.ident.sym, &f.ident.span);
                        }
                        Decl::Var(v) => {
                            for decl in &v.decls {
                                if let Pat::Ident(i) = &decl.name {
                                    collect_possibly_invalid_exports(&i.sym, &i.span);
                                    continue;
                                }

                                // A destructuring pattern is not visible to the
                                // build-time readings of route segment configs,
                                // while the runtime still reads the exported
                                // value, so the config would silently take effect
                                // without being validated.
                                let mut found = Vec::new();
                                collect_destructured_bindings(&decl.name, &mut found);
                                for (name, span) in found {
                                    if !is_route_segment_config(name.as_str()) {
                                        continue;
                                    }

                                    report_error(
                                        &self.filepath,
                                        RSCErrorKind::NextRscErrDestructuredRouteSegmentConfig(
                                            name.to_string(),
                                            span,
                                        ),
                                    );
                                }
                            }
                        }
                        _ => {}
                    },
                    _ => {}
                }
            }

            for (export_name, (kind, span)) in &possibly_invalid_exports {
                match kind {
                    InvalidExportKind::RouteSegmentConfig(property) => {
                        report_error(
                            &self.filepath,
                            RSCErrorKind::NextRscErrIncompatibleRouteSegmentConfig(
                                *span,
                                export_name.to_string(),
                                *property,
                            ),
                        );
                    }
                    InvalidExportKind::RequiresRouteSegmentConfig(property) => {
                        report_error(
                            &self.filepath,
                            RSCErrorKind::NextRscErrRequiresRouteSegmentConfig(
                                *span,
                                export_name.to_string(),
                                *property,
                            ),
                        );
                    }
                    InvalidExportKind::Metadata => {
                        // Client entry can't export `generateMetadata` or `metadata`.
                        if is_client_entry
                            && (export_name == "generateMetadata" || export_name == "metadata")
                        {
                            report_error(
                                &self.filepath,
                                RSCErrorKind::NextRscErrClientMetadataExport((
                                    export_name.to_string(),
                                    *span,
                                )),
                            );
                        }
                        // Server entry can't export `generateMetadata` and `metadata` together,
                        // which is handled separately below.
                    }
                    InvalidExportKind::General => {
                        report_error(
                            &self.filepath,
                            RSCErrorKind::NextRscErrInvalidApi((export_name.to_string(), *span)),
                        );
                    }
                }
            }

            // Server entry can't export `generateMetadata` and `metadata` together.
            if !is_client_entry {
                let export1 = possibly_invalid_exports.get(&atom!("generateMetadata"));
                let export2 = possibly_invalid_exports.get(&atom!("metadata"));

                if let (Some((_, span1)), Some((_, span2))) = (export1, export2) {
                    report_error(
                        &self.filepath,
                        RSCErrorKind::NextRscErrConflictMetadataExport((*span1, *span2)),
                    );
                }
            }
        }
    }

    /// ```js
    /// import dynamic from 'next/dynamic'
    ///
    /// dynamic(() => import(...)) // ✅
    /// dynamic(() => import(...), { ssr: true }) // ✅
    /// dynamic(() => import(...), { ssr: false }) // ❌
    /// ```
    fn check_for_next_ssr_false(&self, node: &CallExpr) -> Option<()> {
        if !self.is_callee_next_dynamic(&node.callee) {
            return None;
        }

        let ssr_arg = node.args.get(1)?;
        let obj = ssr_arg.expr.as_object()?;

        for prop in obj.props.iter().filter_map(|v| v.as_prop()?.as_key_value()) {
            if prop_name_eq(&prop.key, "ssr") {
                let value = prop.value.as_lit()?;
                if let Lit::Bool(Bool { value: false, .. }) = value {
                    report_error(
                        &self.filepath,
                        RSCErrorKind::NextSsrDynamicFalseNotAllowed(node.span),
                    );
                }
            }
        }

        None
    }
}

impl Visit for ReactServerComponentValidator {
    noop_visit_type!();

    // coerce parsed script to run validation for the context, which is still
    // required even if file is empty
    fn visit_script(&mut self, script: &swc_core::ecma::ast::Script) {
        if script.body.is_empty() {
            self.visit_module(&Module::dummy());
        }
    }

    fn visit_call_expr(&mut self, node: &CallExpr) {
        node.visit_children_with(self);

        if self.is_react_server_layer {
            self.check_for_next_ssr_false(node);
        }
    }

    fn visit_module(&mut self, module: &Module) {
        self.imports = ImportMap::analyze(module);

        let (directive, imports, export_names) = collect_module_info(&self.filepath, module);
        let imports = Rc::new(imports);

        self.module_directive = directive;
        self.export_names = export_names;

        // Check for taint API usage without config (runs for all files)
        self.assert_react_taint_apis(&imports);

        if self.is_react_server_layer {
            if directive == Some(ModuleDirective::UseClient) {
                return;
            } else {
                // Only assert server graph if file's bundle target is "server", e.g.
                // * server components pages
                // * pages bundles on SSR layer
                // * middleware
                // * app/pages api routes
                self.assert_server_graph(&imports, module);
            }
        } else {
            // Only assert client graph if the file is not an action or cache file,
            // and bundle target is "client" e.g.
            // * client components pages
            // * pages bundles on browser layer
            if directive != Some(ModuleDirective::UseServer)
                && directive != Some(ModuleDirective::UseCache)
            {
                self.assert_client_graph(&imports);
                self.assert_invalid_api(module, true);
            }
        }

        module.visit_children_with(self);
    }
}

/// Returns a visitor to assert react server components without any transform.
/// This is for the Turbopack which have its own transform phase for the server
/// components proxy.
///
/// This also returns a visitor instead of fold and performs better than running
/// whole transform as a folder.
pub fn server_components_assert(
    filename: FileName,
    config: Config,
    app_dir: Option<PathBuf>,
) -> impl Visit {
    let is_react_server_layer: bool = match &config {
        Config::WithOptions(x) => x.is_react_server_layer,
        _ => false,
    };
    let cache_components_enabled: bool = match &config {
        Config::WithOptions(x) => x.cache_components_enabled,
        _ => false,
    };
    let use_cache_enabled: bool = match &config {
        Config::WithOptions(x) => x.use_cache_enabled,
        _ => false,
    };
    let taint_enabled: bool = match &config {
        Config::WithOptions(x) => x.taint_enabled,
        _ => false,
    };
    let page_extensions: Vec<String> = match &config {
        Config::WithOptions(x) => x.page_extensions.clone(),
        _ => vec![],
    };
    let is_app_router: bool = match &config {
        Config::WithOptions(x) => x.is_app_router,
        _ => false,
    };
    let filename = match filename {
        FileName::Custom(path) => format!("<{path}>"),
        _ => filename.to_string(),
    };
    ReactServerComponentValidator::new(
        is_react_server_layer,
        cache_components_enabled,
        use_cache_enabled,
        taint_enabled,
        filename,
        app_dir,
        page_extensions,
        is_app_router,
    )
}

/// Runs react server component transform for the module proxy, as well as
/// running assertion.
pub fn server_components<C: Comments>(
    filename: Arc<FileName>,
    config: Config,
    comments: C,
    app_dir: Option<PathBuf>,
) -> impl Pass + VisitMut {
    let is_react_server_layer: bool = match &config {
        Config::WithOptions(x) => x.is_react_server_layer,
        _ => false,
    };
    let cache_components_enabled: bool = match &config {
        Config::WithOptions(x) => x.cache_components_enabled,
        _ => false,
    };
    let use_cache_enabled: bool = match &config {
        Config::WithOptions(x) => x.use_cache_enabled,
        _ => false,
    };
    let taint_enabled: bool = match &config {
        Config::WithOptions(x) => x.taint_enabled,
        _ => false,
    };
    let page_extensions: Vec<String> = match &config {
        Config::WithOptions(x) => x.page_extensions.clone(),
        _ => vec![],
    };
    let is_app_router: bool = match &config {
        Config::WithOptions(x) => x.is_app_router,
        _ => false,
    };
    visit_mut_pass(ReactServerComponents {
        is_react_server_layer,
        cache_components_enabled,
        use_cache_enabled,
        taint_enabled,
        comments,
        filepath: match &*filename {
            FileName::Custom(path) => format!("<{path}>"),
            _ => filename.to_string(),
        },
        app_dir,
        page_extensions,
        is_app_router,
    })
}
