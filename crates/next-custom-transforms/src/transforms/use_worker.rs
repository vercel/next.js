//! Implements the `"use worker"` directive.
//!
//! The directive marks async functions that should run in a Web Worker when they are called in
//! the browser. On the server there are no Web Workers, and the functions run in place.
//!
//! There are two forms:
//!
//! - At the top of a module. Every export of the module has to be an async function.
//! - At the top of the body of an async function.
//!
//! In the browser, a module that uses the directive is compiled in three ways, told apart by the
//! query of the module:
//!
//! - No query, the [caller](Variant::Caller): what other modules import. Calls of the worker
//!   functions are forwarded to the worker.
//! - [`USE_WORKER_ENTRY_QUERY`], the [entry](Variant::Entry) of the worker: imports the next
//!   variant and answers the calls.
//! - [`USE_WORKER_MODULE_QUERY`], the [module](Variant::Module) that the worker evaluates: exports
//!   the worker functions.
//!
//! The caller starts the worker with `new Worker(new URL(...))` on its own file, which bundlers
//! understand without further configuration.
//!
//! A function with the directive is moved to the top level of the module. The variables of the
//! enclosing functions that it uses are passed along with every call:
//!
//! ```js
//! function Component({ rate }) {
//!   async function convert(amount) {
//!     'use worker'
//!     return slowConversion(amount, rate)
//!   }
//! }
//! ```
//!
//! becomes, in the module that the worker evaluates
//!
//! ```js
//! export const $$worker_0 = async function (rate, amount) {
//!   return slowConversion(amount, rate)
//! }
//! ```
//!
//! and in the caller
//!
//! ```js
//! const $$worker_0 = proxy('$$worker_0')
//! function Component({ rate }) {
//!   async function convert(...args) {
//!     return $$worker_0(rate, ...args)
//!   }
//! }
//! ```
//!
//! Each of the two only keeps the top-level declarations that it needs: the worker does not
//! evaluate the components of the module, and the caller does not load what only the worker
//! functions use.

use std::mem::take;

use rustc_hash::{FxHashMap, FxHashSet};
use serde::Deserialize;
use swc_core::{
    atoms::{Atom, atom},
    common::{
        DUMMY_SP, Mark, Span, Spanned, SyntaxContext, errors::HANDLER, source_map::PURE_SP,
        util::take::Take,
    },
    ecma::{
        ast::*,
        utils::{ExprFactory, find_pat_ids, private_ident, quote_ident},
        visit::{Visit, VisitMut, VisitMutWith, VisitWith, noop_visit_type},
    },
};

const DIRECTIVE: &str = "use worker";

/// The query of the entry of the worker of a module.
pub const USE_WORKER_ENTRY_QUERY: &str = "__next_use_worker_entry__";
/// The query of the module that the worker of a module evaluates.
pub const USE_WORKER_MODULE_QUERY: &str = "__next_use_worker_module__";

const PROXY_RUNTIME: &str = "next/dist/client/use-worker/proxy";
const WORKER_RUNTIME: &str = "next/dist/client/use-worker/worker";

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Config {
    /// Whether the module is compiled for the browser. Everywhere else the functions run in place.
    pub is_client: bool,
    /// Whether to restart the worker when the module is hot-replaced.
    pub is_development: bool,
    /// The query of the module, with or without the leading `?`.
    #[serde(default)]
    pub resource_query: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Variant {
    Caller,
    Entry,
    Module,
}

impl Variant {
    fn from_query(query: &str) -> Self {
        for part in query.trim_start_matches('?').split('&') {
            match part.split('=').next() {
                Some(USE_WORKER_ENTRY_QUERY) => return Variant::Entry,
                Some(USE_WORKER_MODULE_QUERY) => return Variant::Module,
                _ => {}
            }
        }
        Variant::Caller
    }
}

/// Returns the transform for the `"use worker"` directive.
///
/// - `file_name` is the name of the file of the module, without its directory.
/// - `content_hash` identifies the content of the module.
pub fn use_worker(
    config: Config,
    file_name: &str,
    content_hash: &str,
    unresolved_mark: Mark,
) -> impl Pass + use<> {
    UseWorker {
        variant: Variant::from_query(&config.resource_query),
        config,
        file_name: file_name.to_string(),
        content_hash: content_hash.to_string(),
        unresolved_ctxt: SyntaxContext::empty().apply_mark(unresolved_mark),
    }
}

struct UseWorker {
    config: Config,
    variant: Variant,
    file_name: String,
    content_hash: String,
    unresolved_ctxt: SyntaxContext,
}

impl Pass for UseWorker {
    fn process(&mut self, program: &mut Program) {
        match program {
            Program::Module(module) => self.process_module(module),
            Program::Script(script) => {
                let mut finder = DirectiveFinder::default();
                if let Some((_, span)) = directive(script.body.iter()) {
                    finder.span = Some(span);
                }
                script.visit_with(&mut finder);
                if let Some(span) = finder.span {
                    emit_error(
                        span,
                        "The \"use worker\" directive is only supported in ECMAScript modules.",
                    );
                }
            }
        }
    }
}

impl UseWorker {
    fn process_module(&mut self, module: &mut Module) {
        if let Some((index, span)) = directive(module.body.iter().map_while(ModuleItem::as_stmt)) {
            self.process_worker_module(module, index, span);
        } else {
            self.process_inline_workers(module);
        }
    }

    /// Handles a module with the directive at its top.
    fn process_worker_module(&mut self, module: &mut Module, index: usize, span: Span) {
        let mut has_error = false;

        for item in &module.body[..index] {
            if let ModuleItem::Stmt(stmt) = item
                && let Some(other) = directive_value(stmt)
                && (other == "use client" || other == "use server")
            {
                emit_error(
                    span,
                    &format!(
                        "The \"use worker\" directive can't be combined with \"{other}\" in the \
                         same module."
                    ),
                );
                has_error = true;
            }
        }
        for item in &module.body[index + 1..] {
            let ModuleItem::Stmt(stmt) = item else { break };
            let Some(other) = directive_value(stmt) else {
                break;
            };
            if other == "use client" || other == "use server" {
                emit_error(
                    span,
                    &format!(
                        "The \"use worker\" directive can't be combined with \"{other}\" in the \
                         same module."
                    ),
                );
                has_error = true;
            }
        }

        let exports = match worker_module_exports(module) {
            Ok(exports) => exports,
            Err(()) => return,
        };
        if has_error {
            return;
        }

        module.body.remove(index);
        // The whole module already is a worker function, so to speak.
        module.visit_mut_with(&mut DirectiveRemover);

        if !self.config.is_client {
            return;
        }

        match self.variant {
            Variant::Module => {}
            Variant::Entry => module.body = self.entry_items(),
            Variant::Caller => {
                let proxy = private_ident!("$$worker_proxy");
                let mut items = self.proxy_items(&proxy);
                let mut specifiers = vec![];
                for (index, export) in exports.into_iter().enumerate() {
                    let local = private_ident!(format!("$$worker_export_{index}"));
                    items.push(const_item(local.clone(), proxied(&proxy, &export)));
                    specifiers.push(ExportSpecifier::Named(ExportNamedSpecifier {
                        span: DUMMY_SP,
                        orig: ModuleExportName::Ident(local),
                        exported: Some(module_export_name(export)),
                        is_type_only: false,
                    }));
                }
                if !specifiers.is_empty() {
                    items.push(ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(
                        NamedExport {
                            span: DUMMY_SP,
                            specifiers,
                            src: None,
                            type_only: false,
                            with: None,
                        },
                    )));
                }
                items.extend(self.dispose_items(&proxy));
                module.body = items;
            }
        }
    }

    /// Handles a module that may contain functions with the directive.
    fn process_inline_workers(&mut self, module: &mut Module) {
        let module_bindings = module_bindings(module);
        let mut rewriter = InlineWorkers {
            is_client: self.config.is_client,
            unresolved_ctxt: self.unresolved_ctxt,
            module_bindings: &module_bindings,
            workers: vec![],
            binding_name: None,
            in_worker: false,
        };
        module.visit_mut_with(&mut rewriter);
        let workers = rewriter.workers;

        if workers.is_empty() || !self.config.is_client {
            return;
        }

        // The top-level declarations that the worker functions need, directly or through other
        // declarations.
        let units = units(module, self.unresolved_ctxt);
        let mut worker_refs = RefCollector::new(self.unresolved_ctxt);
        for worker in &workers {
            worker.function.visit_with(&mut worker_refs);
        }
        let needed_by_workers = reachable(&units, worker_refs.refs);

        match self.variant {
            Variant::Entry => module.body = self.entry_items(),
            Variant::Module => {
                let mut items = vec![];
                let mut rest = vec![];
                let body = take(&mut module.body);
                for (index, item) in body.into_iter().enumerate() {
                    let keep = |sub_index: usize| {
                        units.iter().enumerate().any(|(unit_index, unit)| {
                            unit.item == index
                                && unit.sub_index == sub_index
                                && unit.is_declaration
                                && needed_by_workers.contains(&unit_index)
                        })
                    };
                    if let Some(item) = retain_declarations(item, keep, true) {
                        if matches!(item, ModuleItem::ModuleDecl(ModuleDecl::Import(_))) {
                            items.push(item);
                        } else {
                            rest.push(item);
                        }
                    }
                }
                // The worker functions come before the declarations that they use, some of
                // which may call them while the module is evaluated.
                for worker in workers {
                    items.push(ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl {
                        span: DUMMY_SP,
                        decl: const_decl(worker.ident, worker.function),
                    })));
                }
                items.extend(rest);
                module.body = items;
            }
            Variant::Caller => {
                // What is still needed here, now that the worker functions are gone.
                let mut roots = FxHashSet::default();
                for (unit_index, unit) in units.iter().enumerate() {
                    if !unit.is_declaration
                        || unit.is_exported
                        || !needed_by_workers.contains(&unit_index)
                    {
                        roots.extend(unit.refs.iter().cloned());
                    }
                }
                let needed_by_caller = reachable(&units, roots);

                let proxy = private_ident!("$$worker_proxy");
                let mut prelude = self.proxy_items(&proxy);
                for worker in &workers {
                    prelude.push(const_item(
                        worker.ident.clone(),
                        proxied(&proxy, &worker.ident.sym),
                    ));
                }

                let body = take(&mut module.body);
                // Directives (`"use client"`) have to stay at the top, and the imports are kept
                // together.
                let prelude_index = body
                    .iter()
                    .position(|item| match item {
                        ModuleItem::ModuleDecl(ModuleDecl::Import(_)) => false,
                        ModuleItem::Stmt(stmt) => directive_value(stmt).is_none(),
                        ModuleItem::ModuleDecl(_) => true,
                    })
                    .unwrap_or(body.len());
                let mut items = Vec::with_capacity(body.len() + prelude.len() + 2);
                for (index, item) in body.into_iter().enumerate() {
                    if index == prelude_index {
                        items.append(&mut prelude);
                    }
                    let keep = |sub_index: usize| {
                        units.iter().enumerate().all(|(unit_index, unit)| {
                            unit.item != index
                                || unit.sub_index != sub_index
                                || !unit.is_declaration
                                || unit.is_exported
                                || !needed_by_workers.contains(&unit_index)
                                || needed_by_caller.contains(&unit_index)
                        })
                    };
                    items.extend(retain_declarations(item, keep, false));
                }
                items.append(&mut prelude);
                items.extend(self.dispose_items(&proxy));
                module.body = items;
            }
        }
    }

    fn request(&self, query: &str) -> Str {
        format!("./{}?{}", self.file_name, query).into()
    }

    /// ```js
    /// import { createWorkerProxy } from 'next/dist/client/use-worker/proxy'
    /// const proxy = createWorkerProxy(() => new Worker(new URL('./file.js?entry', import.meta.url)))
    /// ```
    fn proxy_items(&self, proxy: &Ident) -> Vec<ModuleItem> {
        let create_proxy = private_ident!("createWorkerProxy");

        let url = NewExpr {
            callee: Box::new(quote_ident!(self.unresolved_ctxt, "URL").into()),
            args: Some(vec![
                Lit::Str(self.request(USE_WORKER_ENTRY_QUERY)).as_arg(),
                MemberExpr {
                    span: DUMMY_SP,
                    obj: Box::new(Expr::MetaProp(MetaPropExpr {
                        span: DUMMY_SP,
                        kind: MetaPropKind::ImportMeta,
                    })),
                    prop: MemberProp::Ident(atom!("url").into()),
                }
                .as_arg(),
            ]),
            ..Default::default()
        };
        let worker = NewExpr {
            callee: Box::new(quote_ident!(self.unresolved_ctxt, "Worker").into()),
            args: Some(vec![url.as_arg()]),
            ..Default::default()
        };
        let create_worker = ArrowExpr {
            body: Box::new(ArrowFunctionBody::Expr(Box::new(worker.into()))),
            ..Default::default()
        };

        vec![
            import_item(
                create_proxy.clone(),
                atom!("createWorkerProxy"),
                PROXY_RUNTIME,
            ),
            const_item(
                proxy.clone(),
                CallExpr {
                    span: PURE_SP,
                    callee: create_proxy.as_callee(),
                    args: vec![create_worker.as_arg()],
                    ..Default::default()
                }
                .into(),
            ),
        ]
    }

    /// ```js
    /// const hot = import.meta.webpackHot || import.meta.turbopackHot
    /// if (hot) hot.dispose(() => proxy.terminate())
    /// ```
    ///
    /// The caller mostly stays the same when a worker function changes. The hash makes every
    /// change of the module a change of the caller, so that it is replaced too. That is when the
    /// worker that runs the previous version of the functions is stopped.
    fn dispose_items(&self, proxy: &Ident) -> Vec<ModuleItem> {
        if !self.config.is_development {
            return vec![];
        }

        let import_meta = |prop: Atom| -> Box<Expr> {
            Box::new(
                MemberExpr {
                    span: DUMMY_SP,
                    obj: Box::new(Expr::MetaProp(MetaPropExpr {
                        span: DUMMY_SP,
                        kind: MetaPropKind::ImportMeta,
                    })),
                    prop: MemberProp::Ident(prop.into()),
                }
                .into(),
            )
        };
        let hot = private_ident!("$$worker_hot");
        let terminate = ArrowExpr {
            body: Box::new(ArrowFunctionBody::Expr(Box::new(
                proxy
                    .clone()
                    .make_member(atom!("terminate").into())
                    .as_call(DUMMY_SP, vec![]),
            ))),
            ..Default::default()
        };
        let dispose = hot.clone().make_member(atom!("dispose").into()).as_call(
            DUMMY_SP,
            vec![
                terminate.as_arg(),
                Lit::Str(self.content_hash.as_str().into()).as_arg(),
            ],
        );

        vec![
            const_item(
                hot.clone(),
                BinExpr {
                    span: DUMMY_SP,
                    op: BinaryOp::LogicalOr,
                    left: import_meta(atom!("webpackHot")),
                    right: import_meta(atom!("turbopackHot")),
                }
                .into(),
            ),
            ModuleItem::Stmt(Stmt::If(IfStmt {
                span: DUMMY_SP,
                test: Box::new(hot.into()),
                cons: Box::new(dispose.into_stmt()),
                alt: None,
            })),
        ]
    }

    /// ```js
    /// import * as workerModule from './file.js?module'
    /// import { exposeWorkerModule } from 'next/dist/client/use-worker/worker'
    /// exposeWorkerModule(workerModule)
    /// ```
    fn entry_items(&self) -> Vec<ModuleItem> {
        let worker_module = private_ident!("workerModule");
        let expose = private_ident!("exposeWorkerModule");

        vec![
            ModuleItem::ModuleDecl(ModuleDecl::Import(ImportDecl {
                span: DUMMY_SP,
                specifiers: vec![ImportSpecifier::Namespace(ImportStarAsSpecifier {
                    span: DUMMY_SP,
                    local: worker_module.clone(),
                })],
                src: Box::new(self.request(USE_WORKER_MODULE_QUERY)),
                type_only: false,
                with: None,
                phase: Default::default(),
            })),
            import_item(expose.clone(), atom!("exposeWorkerModule"), WORKER_RUNTIME),
            ModuleItem::Stmt(
                expose
                    .as_call(DUMMY_SP, vec![worker_module.as_arg()])
                    .into_stmt(),
            ),
        ]
    }
}

fn emit_error(span: Span, message: &str) {
    HANDLER.with(|handler| handler.struct_span_err(span, message).emit());
}

fn directive_value(stmt: &Stmt) -> Option<&str> {
    if let Stmt::Expr(ExprStmt { expr, .. }) = stmt
        && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr
    {
        value.as_str()
    } else {
        None
    }
}

/// Finds the `"use worker"` directive in the directive prologue that `stmts` start with.
fn directive<'a>(stmts: impl Iterator<Item = &'a Stmt>) -> Option<(usize, Span)> {
    for (index, stmt) in stmts.enumerate() {
        match directive_value(stmt) {
            Some(DIRECTIVE) => return Some((index, stmt.span())),
            Some(_) => {}
            None => return None,
        }
    }
    None
}

fn function_directive(body: &Option<FunctionBody>) -> Option<(usize, Span)> {
    directive(body.as_ref()?.stmts.iter())
}

fn arrow_directive(body: &ArrowFunctionBody) -> Option<(usize, Span)> {
    match body {
        ArrowFunctionBody::FunctionBody(block) => directive(block.stmts.iter()),
        ArrowFunctionBody::Expr(_) => None,
    }
}

/// Finds a function with the directive.
#[derive(Default)]
struct DirectiveFinder {
    span: Option<Span>,
}

impl Visit for DirectiveFinder {
    noop_visit_type!();

    fn visit_function(&mut self, function: &Function) {
        if let Some((_, span)) = function_directive(&function.body) {
            self.span.get_or_insert(span);
        }
        function.visit_children_with(self);
    }

    fn visit_arrow_expr(&mut self, arrow: &ArrowExpr) {
        if let Some((_, span)) = arrow_directive(&arrow.body) {
            self.span.get_or_insert(span);
        }
        arrow.visit_children_with(self);
    }
}

/// Removes the directive from functions in code that already runs in a worker.
struct DirectiveRemover;

impl VisitMut for DirectiveRemover {
    fn visit_mut_function(&mut self, function: &mut Function) {
        if let Some((index, _)) = function_directive(&function.body)
            && let Some(body) = &mut function.body
        {
            body.stmts.remove(index);
        }
        function.visit_mut_children_with(self);
    }

    fn visit_mut_arrow_expr(&mut self, arrow: &mut ArrowExpr) {
        if let Some((index, _)) = arrow_directive(&arrow.body)
            && let ArrowFunctionBody::FunctionBody(body) = &mut *arrow.body
        {
            body.stmts.remove(index);
        }
        arrow.visit_mut_children_with(self);
    }
}

fn module_export_name(name: Atom) -> ModuleExportName {
    if Ident::verify_symbol(&name).is_ok() || name == "default" {
        ModuleExportName::Ident(Ident::new_no_ctxt(name, DUMMY_SP))
    } else {
        ModuleExportName::Str(name.as_str().into())
    }
}

fn exported_name(name: &ModuleExportName) -> Atom {
    match name {
        ModuleExportName::Ident(ident) => ident.sym.clone(),
        ModuleExportName::Str(str) => str.value.to_string_lossy().as_ref().into(),
    }
}

fn import_item(local: Ident, imported: Atom, source: &str) -> ModuleItem {
    ModuleItem::ModuleDecl(ModuleDecl::Import(ImportDecl {
        span: DUMMY_SP,
        specifiers: vec![ImportSpecifier::Named(ImportNamedSpecifier {
            span: DUMMY_SP,
            local,
            imported: Some(ModuleExportName::Ident(Ident::new_no_ctxt(
                imported, DUMMY_SP,
            ))),
            is_type_only: false,
        })],
        src: Box::new(source.into()),
        type_only: false,
        with: None,
        phase: Default::default(),
    }))
}

fn const_decl(name: Ident, init: Box<Expr>) -> Decl {
    Decl::Var(Box::new(VarDecl {
        kind: VarDeclKind::Const,
        decls: vec![VarDeclarator {
            span: DUMMY_SP,
            name: Pat::Ident(name.into()),
            init: Some(init),
            definite: false,
        }],
        ..Default::default()
    }))
}

fn const_item(name: Ident, init: Box<Expr>) -> ModuleItem {
    ModuleItem::Stmt(Stmt::Decl(const_decl(name, init)))
}

/// `proxy("name")`
fn proxied(proxy: &Ident, name: &Atom) -> Box<Expr> {
    Box::new(
        CallExpr {
            span: PURE_SP,
            callee: proxy.clone().as_callee(),
            args: vec![Lit::Str(name.as_str().into()).as_arg()],
            ..Default::default()
        }
        .into(),
    )
}

fn unwrap_expr(mut expr: &Expr) -> &Expr {
    loop {
        expr = match expr {
            Expr::Paren(e) => &e.expr,
            Expr::TsAs(e) => &e.expr,
            Expr::TsSatisfies(e) => &e.expr,
            Expr::TsNonNull(e) => &e.expr,
            Expr::TsTypeAssertion(e) => &e.expr,
            Expr::TsConstAssertion(e) => &e.expr,
            _ => return expr,
        }
    }
}

/// Whether an expression is a function that can run in a worker, if it is a function at all.
fn is_async_function_expr(expr: &Expr) -> Option<bool> {
    match unwrap_expr(expr) {
        Expr::Fn(f) => Some(f.function.is_async && !f.function.is_generator),
        Expr::Arrow(arrow) => Some(arrow.is_async && !arrow.is_generator),
        _ => None,
    }
}

/// Returns the names of the exports of a module with the directive at its top. Reports the
/// exports that are not known to be async functions.
fn worker_module_exports(module: &Module) -> Result<Vec<Atom>, ()> {
    // Top-level bindings that can be exported with `export { name }` or `export default name`,
    // and whether they are async functions.
    let mut functions: FxHashMap<Id, bool> = FxHashMap::default();
    // Top-level types, which can be exported without the `type` keyword.
    let mut types: FxHashSet<Id> = FxHashSet::default();

    for item in &module.body {
        let decl = match item {
            ModuleItem::Stmt(Stmt::Decl(decl)) => decl,
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export)) => &export.decl,
            _ => continue,
        };
        match decl {
            Decl::Fn(f) => {
                functions.insert(
                    f.ident.to_id(),
                    f.function.is_async && !f.function.is_generator,
                );
            }
            Decl::Var(var) => {
                for declarator in &var.decls {
                    if let Pat::Ident(name) = &declarator.name
                        && let Some(init) = &declarator.init
                        && let Some(is_async) = is_async_function_expr(init)
                    {
                        functions.insert(name.to_id(), is_async);
                    }
                }
            }
            Decl::TsInterface(interface) => {
                types.insert(interface.id.to_id());
            }
            Decl::TsTypeAlias(alias) => {
                types.insert(alias.id.to_id());
            }
            _ => {}
        }
    }

    let mut exports = vec![];
    let mut has_error = false;
    let mut invalid = |span: Span, what: &str| {
        emit_error(
            span,
            &format!(
                "Only async functions can be exported from a \"use worker\" module, because \
                 calling them from another thread is always asynchronous. {what}"
            ),
        );
        has_error = true;
    };

    for item in &module.body {
        let ModuleItem::ModuleDecl(decl) = item else {
            continue;
        };
        match decl {
            ModuleDecl::ExportDecl(export) => match &export.decl {
                Decl::Fn(f) => {
                    if f.function.is_async && !f.function.is_generator {
                        exports.push(f.ident.sym.clone());
                    } else {
                        invalid(
                            f.ident.span,
                            &format!("\"{}\" is not an async function.", f.ident.sym),
                        );
                    }
                }
                Decl::Var(var) => {
                    for declarator in &var.decls {
                        match &declarator.name {
                            Pat::Ident(name)
                                if declarator.init.as_deref().and_then(is_async_function_expr)
                                    == Some(true) =>
                            {
                                exports.push(name.sym.clone());
                            }
                            Pat::Ident(name) => invalid(
                                name.span,
                                &format!("\"{}\" is not an async function.", name.sym),
                            ),
                            pat => invalid(pat.span(), "Destructured exports are not supported."),
                        }
                    }
                }
                // Types don't exist at runtime.
                Decl::TsInterface(_) | Decl::TsTypeAlias(_) => {}
                decl => invalid(decl.span(), "This export is not an async function."),
            },
            ModuleDecl::ExportDefaultDecl(export) => match &export.decl {
                DefaultDecl::Fn(f) if f.function.is_async && !f.function.is_generator => {
                    exports.push(atom!("default"));
                }
                DefaultDecl::TsInterfaceDecl(_) => {}
                _ => invalid(export.span, "The default export is not an async function."),
            },
            ModuleDecl::ExportDefaultExpr(export) => {
                let is_async = match unwrap_expr(&export.expr) {
                    Expr::Ident(ident) => functions.get(&ident.to_id()).copied(),
                    expr => is_async_function_expr(expr),
                };
                if is_async == Some(true) {
                    exports.push(atom!("default"));
                } else {
                    invalid(export.span, "The default export is not an async function.");
                }
            }
            ModuleDecl::ExportNamed(named) => {
                if named.type_only {
                    continue;
                }
                for specifier in &named.specifiers {
                    let ExportSpecifier::Named(specifier) = specifier else {
                        invalid(specifier.span(), "Re-exports are not supported.");
                        continue;
                    };
                    if specifier.is_type_only {
                        continue;
                    }
                    if named.src.is_some() {
                        // Re-exports can't be checked without looking at the other module.
                        invalid(specifier.span, "Re-exports are not supported.");
                        continue;
                    }
                    let ModuleExportName::Ident(local) = &specifier.orig else {
                        continue;
                    };
                    if types.contains(&local.to_id()) {
                        continue;
                    }
                    if functions.get(&local.to_id()) == Some(&true) {
                        exports.push(exported_name(
                            specifier.exported.as_ref().unwrap_or(&specifier.orig),
                        ));
                    } else {
                        invalid(
                            specifier.span,
                            &format!("\"{}\" is not an async function.", local.sym),
                        );
                    }
                }
            }
            ModuleDecl::ExportAll(export) => {
                if !export.type_only {
                    invalid(export.span, "Re-exports are not supported.");
                }
            }
            ModuleDecl::TsExportAssignment(export) => {
                invalid(export.span, "`export =` is not supported.");
            }
            _ => {}
        }
    }

    if has_error { Err(()) } else { Ok(exports) }
}

/// The bindings that are declared at the top level of a module. A function that is moved to the
/// top level can keep using them.
fn module_bindings(module: &Module) -> FxHashSet<Id> {
    let mut bindings = FxHashSet::default();
    for item in &module.body {
        match item {
            ModuleItem::ModuleDecl(ModuleDecl::Import(import)) => {
                for specifier in &import.specifiers {
                    bindings.insert(specifier.local().to_id());
                }
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl { decl, .. }))
            | ModuleItem::Stmt(Stmt::Decl(decl)) => {
                bindings.extend(declared_ids(decl));
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(export)) => match &export.decl {
                DefaultDecl::Fn(FnExpr {
                    ident: Some(ident), ..
                })
                | DefaultDecl::Class(ClassExpr {
                    ident: Some(ident), ..
                }) => {
                    bindings.insert(ident.to_id());
                }
                _ => {}
            },
            _ => {}
        }
    }
    bindings
}

fn declared_ids(decl: &Decl) -> Vec<Id> {
    match decl {
        Decl::Class(class) => vec![class.ident.to_id()],
        Decl::Fn(f) => vec![f.ident.to_id()],
        Decl::Var(var) => find_pat_ids(&var.decls),
        Decl::Using(using) => find_pat_ids(&using.decls),
        Decl::TsEnum(ts_enum) => vec![ts_enum.id.to_id()],
        Decl::TsModule(ts_module) => match &ts_module.id {
            TsModuleName::Ident(ident) => vec![ident.to_id()],
            TsModuleName::Str(_) => vec![],
        },
        Decl::TsInterface(_) | Decl::TsTypeAlias(_) => vec![],
    }
}

/// Collects the identifiers that a piece of code refers to and the bindings that it declares.
struct RefCollector {
    unresolved_ctxt: SyntaxContext,
    /// In order of appearance.
    refs: Vec<Id>,
    seen: FxHashSet<Id>,
    decls: FxHashSet<Id>,
    in_assign_target: bool,
}

impl RefCollector {
    fn new(unresolved_ctxt: SyntaxContext) -> Self {
        Self {
            unresolved_ctxt,
            refs: vec![],
            seen: FxHashSet::default(),
            decls: FxHashSet::default(),
            in_assign_target: false,
        }
    }

    fn add_ref(&mut self, ident: &Ident) {
        // Globals are unresolved. Labels and the names of intrinsic JSX elements have no syntax
        // context at all.
        if ident.ctxt == self.unresolved_ctxt || ident.ctxt == SyntaxContext::empty() {
            return;
        }
        let id = ident.to_id();
        if self.seen.insert(id.clone()) {
            self.refs.push(id);
        }
    }

    fn not_in_assign_target(&mut self, visit: impl FnOnce(&mut Self)) {
        let in_assign_target = take(&mut self.in_assign_target);
        visit(self);
        self.in_assign_target = in_assign_target;
    }
}

impl Visit for RefCollector {
    noop_visit_type!();

    fn visit_ident(&mut self, ident: &Ident) {
        self.add_ref(ident);
    }

    fn visit_binding_ident(&mut self, ident: &BindingIdent) {
        if self.in_assign_target {
            // `name = value` assigns to a binding from somewhere else.
            self.add_ref(ident);
        } else {
            self.decls.insert(ident.to_id());
        }
    }

    fn visit_assign_target(&mut self, target: &AssignTarget) {
        let in_assign_target = std::mem::replace(&mut self.in_assign_target, true);
        target.visit_children_with(self);
        self.in_assign_target = in_assign_target;
    }

    fn visit_fn_decl(&mut self, f: &FnDecl) {
        self.decls.insert(f.ident.to_id());
        f.function.visit_with(self);
    }

    fn visit_fn_expr(&mut self, f: &FnExpr) {
        if let Some(ident) = &f.ident {
            self.decls.insert(ident.to_id());
        }
        f.function.visit_with(self);
    }

    fn visit_class_decl(&mut self, class: &ClassDecl) {
        self.decls.insert(class.ident.to_id());
        class.class.visit_with(self);
    }

    fn visit_class_expr(&mut self, class: &ClassExpr) {
        if let Some(ident) = &class.ident {
            self.decls.insert(ident.to_id());
        }
        class.class.visit_with(self);
    }

    fn visit_ts_enum_decl(&mut self, ts_enum: &TsEnumDecl) {
        self.decls.insert(ts_enum.id.to_id());
        ts_enum.members.visit_with(self);
    }

    fn visit_function(&mut self, function: &Function) {
        self.not_in_assign_target(|this| function.visit_children_with(this));
    }

    fn visit_arrow_expr(&mut self, arrow: &ArrowExpr) {
        self.not_in_assign_target(|this| arrow.visit_children_with(this));
    }
}

/// A function with the directive that was moved out of its place.
struct Worker {
    /// The top-level binding of the function, which is also the name of its export.
    ident: Ident,
    /// The function, with the variables that it captures as its first parameters.
    function: Box<Expr>,
}

struct InlineWorkers<'a> {
    is_client: bool,
    unresolved_ctxt: SyntaxContext,
    module_bindings: &'a FxHashSet<Id>,
    workers: Vec<Worker>,
    /// The variable that the visited function is the initial value of.
    binding_name: Option<Ident>,
    /// Whether the visited code is part of a function with the directive.
    in_worker: bool,
}

impl InlineWorkers<'_> {
    /// Whether the function with the directive at `span` can run in a worker. Reports it if not.
    fn can_run_in_worker(span: Span, is_async: bool, is_generator: bool) -> bool {
        if !is_async || is_generator {
            emit_error(
                span,
                "Only async functions can use the \"use worker\" directive, because calling them \
                 from another thread is always asynchronous.",
            );
            return false;
        }
        true
    }

    /// Returns the variables of the enclosing functions that `collector` saw a use of, and
    /// whether one of `own_names` is used.
    fn captured(&self, collector: RefCollector, own_names: &[Ident]) -> (Vec<Ident>, Vec<Ident>) {
        let mut captured = vec![];
        let mut used_own_names = vec![];
        for id in collector.refs {
            if collector.decls.contains(&id) || self.module_bindings.contains(&id) {
                continue;
            }
            if let Some(own_name) = own_names.iter().find(|name| name.to_id() == id) {
                used_own_names.push(own_name.clone());
            } else {
                captured.push(Ident::new(id.0, DUMMY_SP, id.1));
            }
        }
        (captured, used_own_names)
    }

    /// The statements of the body of a function that forwards its arguments to `worker`:
    ///
    /// ```js
    /// return worker(captured, ...args)
    /// ```
    fn forward(worker: &Ident, captured: &[Ident], args: &Ident) -> Vec<Stmt> {
        let mut call_args: Vec<ExprOrSpread> = captured
            .iter()
            .map(|ident| ident.clone().as_arg())
            .collect();
        call_args.push(ExprOrSpread {
            spread: Some(DUMMY_SP),
            expr: Box::new(args.clone().into()),
        });
        vec![Stmt::Return(ReturnStmt {
            span: DUMMY_SP,
            arg: Some(Box::new(worker.clone().as_call(DUMMY_SP, call_args))),
        })]
    }

    fn rest_pat(args: &Ident) -> Pat {
        Pat::Rest(RestPat {
            span: DUMMY_SP,
            dot3_token: DUMMY_SP,
            arg: Box::new(Pat::Ident(args.clone().into())),
            type_ann: None,
        })
    }

    /// The statements that make the names that a worker function goes by in its original place
    /// available to the function itself, for recursion:
    ///
    /// ```js
    /// const name = (...args) => worker(captured, ...args)
    /// ```
    fn own_name_stmts(worker: &Ident, captured: &[Ident], own_names: Vec<Ident>) -> Vec<Stmt> {
        own_names
            .into_iter()
            .map(|own_name| {
                let args = private_ident!("args");
                Stmt::Decl(const_decl(
                    own_name,
                    Box::new(
                        ArrowExpr {
                            params: vec![Self::rest_pat(&args)],
                            body: Box::new(ArrowFunctionBody::FunctionBody(FunctionBody {
                                stmts: Self::forward(worker, captured, &args),
                                ..Default::default()
                            })),
                            ..Default::default()
                        }
                        .into(),
                    ),
                ))
            })
            .collect()
    }

    fn next_worker_ident(&self) -> Ident {
        private_ident!(format!("$$worker_{}", self.workers.len()))
    }

    /// Handles a function that may have the directive. `own_names` are the bindings that refer to
    /// the function from inside of it.
    fn visit_function_with_names(&mut self, function: &mut Function, own_names: &[Ident]) {
        let Some((index, span)) = function_directive(&function.body) else {
            function.visit_mut_children_with(self);
            return;
        };
        let body = function.body.as_mut().unwrap();
        body.stmts.remove(index);

        let is_worker = Self::can_run_in_worker(span, function.is_async, function.is_generator);
        // On the server, and in a function that already runs in a worker, the function runs in
        // place.
        let extract = is_worker && self.is_client && !self.in_worker;

        let in_worker = self.in_worker;
        self.in_worker = in_worker || is_worker;
        function.visit_mut_children_with(self);
        self.in_worker = in_worker;

        if !extract {
            return;
        }

        let mut collector = RefCollector::new(self.unresolved_ctxt);
        function.params.visit_with(&mut collector);
        function.body.visit_with(&mut collector);
        let (captured, used_own_names) = self.captured(collector, own_names);

        let worker = self.next_worker_ident();
        let args = private_ident!("args");

        let mut moved = function.take();
        // Keep what describes the function to its callers in place.
        function.span = moved.span;
        function.ctxt = moved.ctxt;
        function.is_async = true;
        function.decorators = take(&mut moved.decorators);
        function.params = vec![Self::rest_pat(&args).into()];
        function.body = Some(FunctionBody {
            stmts: Self::forward(&worker, &captured, &args),
            ..Default::default()
        });

        let mut params: Vec<Param> = captured
            .iter()
            .map(|ident| Pat::Ident(ident.clone().into()).into())
            .collect();
        params.append(&mut moved.params);
        moved.params = params;
        moved.this_param = None;
        if let Some(body) = &mut moved.body {
            let mut stmts = Self::own_name_stmts(&worker, &captured, used_own_names);
            stmts.append(&mut body.stmts);
            body.stmts = stmts;
        }

        self.workers.push(Worker {
            ident: worker,
            function: Box::new(
                FnExpr {
                    ident: None,
                    function: Box::new(moved),
                }
                .into(),
            ),
        });
    }
}

impl VisitMut for InlineWorkers<'_> {
    fn visit_mut_var_declarator(&mut self, declarator: &mut VarDeclarator) {
        declarator.name.visit_mut_with(self);
        if let Pat::Ident(name) = &declarator.name
            && let Some(init) = &declarator.init
            && matches!(&**init, Expr::Fn(_) | Expr::Arrow(_))
        {
            self.binding_name = Some(name.id.clone());
        }
        declarator.init.visit_mut_with(self);
        self.binding_name = None;
    }

    fn visit_mut_fn_decl(&mut self, f: &mut FnDecl) {
        self.binding_name = None;
        let own_names = [f.ident.clone()];
        self.visit_function_with_names(&mut f.function, &own_names);
    }

    fn visit_mut_fn_expr(&mut self, f: &mut FnExpr) {
        let mut own_names: Vec<Ident> = self.binding_name.take().into_iter().collect();
        own_names.extend(f.ident.clone());
        self.visit_function_with_names(&mut f.function, &own_names);
    }

    /// The functions that are not handled above: methods, getters and setters.
    fn visit_mut_function(&mut self, function: &mut Function) {
        self.binding_name = None;
        if let Some((index, span)) = function_directive(&function.body) {
            if let Some(body) = &mut function.body {
                body.stmts.remove(index);
            }
            // In a function that already runs in a worker, there is nothing to do.
            if !self.in_worker {
                emit_error(
                    span,
                    "The \"use worker\" directive is not supported in methods. Use a function \
                     declaration, a function expression or an arrow function.",
                );
            }
        }
        function.visit_mut_children_with(self);
    }

    fn visit_mut_arrow_expr(&mut self, arrow: &mut ArrowExpr) {
        let own_names: Vec<Ident> = self.binding_name.take().into_iter().collect();

        let Some((index, span)) = arrow_directive(&arrow.body) else {
            arrow.visit_mut_children_with(self);
            return;
        };
        let ArrowFunctionBody::FunctionBody(body) = &mut *arrow.body else {
            unreachable!("only a block can have a directive")
        };
        body.stmts.remove(index);

        let is_worker = Self::can_run_in_worker(span, arrow.is_async, arrow.is_generator);
        let extract = is_worker && self.is_client && !self.in_worker;

        let in_worker = self.in_worker;
        self.in_worker = in_worker || is_worker;
        arrow.visit_mut_children_with(self);
        self.in_worker = in_worker;

        if !extract {
            return;
        }

        let mut collector = RefCollector::new(self.unresolved_ctxt);
        arrow.params.visit_with(&mut collector);
        arrow.body.visit_with(&mut collector);
        let (captured, used_own_names) = self.captured(collector, &own_names);

        let worker = self.next_worker_ident();
        let args = private_ident!("args");

        let mut moved = arrow.take();
        arrow.span = moved.span;
        arrow.ctxt = moved.ctxt;
        arrow.is_async = true;
        arrow.params = vec![Self::rest_pat(&args)];
        *arrow.body = ArrowFunctionBody::FunctionBody(FunctionBody {
            stmts: Self::forward(&worker, &captured, &args),
            ..Default::default()
        });

        let mut params: Vec<Pat> = captured
            .iter()
            .map(|ident| Pat::Ident(ident.clone().into()))
            .collect();
        params.append(&mut moved.params);
        moved.params = params;
        if let ArrowFunctionBody::FunctionBody(body) = &mut *moved.body {
            let mut stmts = Self::own_name_stmts(&worker, &captured, used_own_names);
            stmts.append(&mut body.stmts);
            body.stmts = stmts;
        }

        self.workers.push(Worker {
            ident: worker,
            function: Box::new(moved.into()),
        });
    }
}

/// A part of a module item that can be kept or removed on its own: an import specifier, a
/// variable declarator, or the whole item.
struct Unit {
    /// The index of the module item.
    item: usize,
    /// The index of the import specifier or variable declarator in the item.
    sub_index: usize,
    /// Whether the unit only declares bindings. Everything else is evaluated for its effect.
    is_declaration: bool,
    is_exported: bool,
    declared: Vec<Id>,
    refs: Vec<Id>,
}

fn units(module: &Module, unresolved_ctxt: SyntaxContext) -> Vec<Unit> {
    let refs_of = |node: &dyn Fn(&mut RefCollector)| {
        let mut collector = RefCollector::new(unresolved_ctxt);
        node(&mut collector);
        collector.refs
    };
    let mut units = vec![];

    for (item_index, item) in module.body.iter().enumerate() {
        let (decl, is_exported) = match item {
            ModuleItem::ModuleDecl(ModuleDecl::Import(import))
                if !import.specifiers.is_empty() && !import.type_only =>
            {
                for (sub_index, specifier) in import.specifiers.iter().enumerate() {
                    units.push(Unit {
                        item: item_index,
                        sub_index,
                        is_declaration: true,
                        is_exported: false,
                        declared: vec![specifier.local().to_id()],
                        refs: vec![],
                    });
                }
                continue;
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export)) => (&export.decl, true),
            ModuleItem::Stmt(Stmt::Decl(decl)) => (decl, false),
            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(ExportDefaultDecl {
                decl:
                    DefaultDecl::Fn(FnExpr {
                        ident: Some(ident), ..
                    })
                    | DefaultDecl::Class(ClassExpr {
                        ident: Some(ident), ..
                    }),
                ..
            })) => {
                units.push(Unit {
                    item: item_index,
                    sub_index: 0,
                    is_declaration: true,
                    is_exported: true,
                    declared: vec![ident.to_id()],
                    refs: refs_of(&|collector| item.visit_with(collector)),
                });
                continue;
            }
            item => {
                units.push(Unit {
                    item: item_index,
                    sub_index: 0,
                    is_declaration: false,
                    is_exported: false,
                    declared: vec![],
                    refs: refs_of(&|collector| item.visit_with(collector)),
                });
                continue;
            }
        };

        match decl {
            Decl::Var(var) => {
                for (sub_index, declarator) in var.decls.iter().enumerate() {
                    units.push(Unit {
                        item: item_index,
                        sub_index,
                        is_declaration: true,
                        is_exported,
                        declared: find_pat_ids(&declarator.name),
                        refs: refs_of(&|collector| declarator.visit_with(collector)),
                    });
                }
            }
            Decl::Using(_) => units.push(Unit {
                item: item_index,
                sub_index: 0,
                is_declaration: false,
                is_exported,
                declared: declared_ids(decl),
                refs: refs_of(&|collector| decl.visit_with(collector)),
            }),
            decl => units.push(Unit {
                item: item_index,
                sub_index: 0,
                is_declaration: true,
                is_exported,
                declared: declared_ids(decl),
                refs: refs_of(&|collector| decl.visit_with(collector)),
            }),
        }
    }

    units
}

/// Returns the indices of the units that declare `refs`, or something that those units refer to.
fn reachable(units: &[Unit], refs: impl IntoIterator<Item = Id>) -> FxHashSet<usize> {
    let mut declaring: FxHashMap<&Id, usize> = FxHashMap::default();
    for (index, unit) in units.iter().enumerate() {
        for id in &unit.declared {
            declaring.insert(id, index);
        }
    }

    let mut reached = FxHashSet::default();
    let mut queue: Vec<Id> = refs.into_iter().collect();
    while let Some(id) = queue.pop() {
        if let Some(&index) = declaring.get(&id)
            && reached.insert(index)
        {
            queue.extend(units[index].refs.iter().cloned());
        }
    }
    reached
}

/// Removes the declarations of a module item for which `keep` returns false, given the index of
/// the declaration in the item (see [`Unit::sub_index`]). Returns `None` when nothing is left of
/// the item.
///
/// With `only_declarations`, the result is not exported, and everything that is not a declaration
/// of a value is removed as well.
fn retain_declarations(
    item: ModuleItem,
    keep: impl Fn(usize) -> bool,
    only_declarations: bool,
) -> Option<ModuleItem> {
    let retain_decl = |decl: Decl| -> Option<Decl> {
        match decl {
            Decl::Var(mut var) => {
                let mut sub_index = 0;
                var.decls.retain(|_| {
                    sub_index += 1;
                    keep(sub_index - 1)
                });
                (!var.decls.is_empty()).then_some(Decl::Var(var))
            }
            Decl::TsInterface(_) | Decl::TsTypeAlias(_) if only_declarations => None,
            decl => keep(0).then_some(decl),
        }
    };

    match item {
        ModuleItem::ModuleDecl(ModuleDecl::Import(mut import))
            if !import.specifiers.is_empty() && !import.type_only =>
        {
            let mut sub_index = 0;
            import.specifiers.retain(|_| {
                sub_index += 1;
                keep(sub_index - 1)
            });
            // An import that is no longer used is assumed to have been there for its bindings,
            // not for its effect.
            (!import.specifiers.is_empty())
                .then_some(ModuleItem::ModuleDecl(ModuleDecl::Import(import)))
        }
        ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export)) => {
            let decl = retain_decl(export.decl)?;
            Some(if only_declarations {
                ModuleItem::Stmt(Stmt::Decl(decl))
            } else {
                ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl {
                    span: export.span,
                    decl,
                }))
            })
        }
        ModuleItem::Stmt(Stmt::Decl(decl)) => {
            Some(ModuleItem::Stmt(Stmt::Decl(retain_decl(decl)?)))
        }
        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(export)) if only_declarations => {
            if !keep(0) {
                return None;
            }
            match export.decl {
                DefaultDecl::Fn(FnExpr {
                    ident: Some(ident),
                    function,
                }) => Some(ModuleItem::Stmt(Stmt::Decl(Decl::Fn(FnDecl {
                    ident,
                    declare: false,
                    function,
                })))),
                DefaultDecl::Class(ClassExpr {
                    ident: Some(ident),
                    class,
                }) => Some(ModuleItem::Stmt(Stmt::Decl(Decl::Class(ClassDecl {
                    ident,
                    declare: false,
                    class,
                })))),
                _ => None,
            }
        }
        item if only_declarations => {
            let _ = item;
            None
        }
        item => Some(item),
    }
}
