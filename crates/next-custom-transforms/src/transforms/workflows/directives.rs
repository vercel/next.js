use swc_core::{
    common::{Span, errors::HANDLER},
    ecma::{
        ast::*,
        visit::{Visit, VisitWith, noop_visit_type},
    },
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Directive {
    Step,
    Workflow,
}

impl Directive {
    pub const fn as_str(self) -> &'static str {
        match self {
            Directive::Step => "use step",
            Directive::Workflow => "use workflow",
        }
    }

    pub const fn other(self) -> Self {
        match self {
            Directive::Step => Directive::Workflow,
            Directive::Workflow => Directive::Step,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub enum DirectiveLocation {
    Module,
    FunctionBody,
}

#[derive(Debug, Clone)]
pub enum WorkflowErrorKind {
    NonAsyncFunction {
        span: Span,
        directive: &'static str,
    },
    MisplacedDirective {
        span: Span,
        directive: String,
        location: DirectiveLocation,
    },
    MisspelledDirective {
        span: Span,
        directive: String,
        expected: &'static str,
    },
    ForbiddenExpression {
        span: Span,
        expr: &'static str,
        directive: &'static str,
    },
    InvalidExport {
        span: Span,
        directive: &'static str,
    },
    NestedClass {
        span: Span,
        feature: &'static str,
    },
    UnsupportedWorkflowTarget {
        span: Span,
        kind: &'static str,
    },
}

pub fn emit_error(error: WorkflowErrorKind) {
    let (span, msg) = match error {
        WorkflowErrorKind::NonAsyncFunction { span, directive } => (
            span,
            format!("Functions marked with \"{directive}\" must be async functions"),
        ),
        WorkflowErrorKind::MisplacedDirective {
            span,
            directive,
            location,
        } => (
            span,
            format!(
                "The \"{directive}\" directive must be at the top of the {}",
                match location {
                    DirectiveLocation::Module => "file",
                    DirectiveLocation::FunctionBody => "function body",
                }
            ),
        ),
        WorkflowErrorKind::MisspelledDirective {
            span,
            directive,
            expected,
        } => (
            span,
            format!("Did you mean \"{expected}\"? \"{directive}\" is not a supported directive"),
        ),
        WorkflowErrorKind::ForbiddenExpression {
            span,
            expr,
            directive,
        } => (
            span,
            format!("Functions marked with \"{directive}\" cannot use `{expr}`"),
        ),
        WorkflowErrorKind::InvalidExport { span, directive } => (
            span,
            if directive == "use step" {
                format!("Only functions can be exported from a \"{directive}\" file")
            } else {
                format!("Only async functions can be exported from a \"{directive}\" file")
            },
        ),
        WorkflowErrorKind::NestedClass { span, feature } => (
            span,
            format!(
                "Classes using {feature} must be declared at the top level of the module, not \
                 inside a function. Registration runs at module load and cannot reach a class \
                 declared in an inner scope"
            ),
        ),
        WorkflowErrorKind::UnsupportedWorkflowTarget { span, kind } => (
            span,
            format!(
                "{kind} cannot be marked with \"use workflow\". Only static methods, functions, \
                 and object methods are supported."
            ),
        ),
    };

    HANDLER.with(|handler| handler.struct_span_err(span, &msg).emit());
}

/// Returns true if `a` and `b` are within Levenshtein edit distance 1.
pub fn is_edit_distance_one(a: &str, b: &str) -> bool {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a.len().abs_diff(b.len()) > 1 {
        return false;
    }

    let (mut i, mut j, mut diffs) = (0, 0, 0);
    while i < a.len() && j < b.len() {
        if a[i] != b[j] {
            diffs += 1;
            if diffs > 1 {
                return false;
            }
            if a.len() > b.len() {
                i += 1;
            } else if b.len() > a.len() {
                j += 1;
            } else {
                i += 1;
                j += 1;
            }
        } else {
            i += 1;
            j += 1;
        }
    }
    diffs + (a.len() - i) + (b.len() - j) == 1
}

/// Matches the TypeScript lowered `using` pattern:
/// `const env = { stack: [], error: void 0, hasError: false }; try { ... } catch (e) {} finally {}`
fn get_using_try_block(stmts: &[Stmt]) -> Option<&BlockStmt> {
    let [Stmt::Decl(Decl::Var(var_decl)), Stmt::Try(try_stmt), ..] = stmts else {
        return None;
    };
    if var_decl.decls.len() != 1 || try_stmt.handler.is_none() || try_stmt.finalizer.is_none() {
        return None;
    }
    let Expr::Object(obj) = var_decl.decls[0].init.as_deref()? else {
        return None;
    };
    if obj.props.len() != 3 {
        return None;
    }
    let (mut stack, mut error, mut has_error) = (false, false, false);
    for prop in &obj.props {
        if let PropOrSpread::Prop(p) = prop
            && let Prop::KeyValue(kv) = &**p
            && let PropName::Ident(id) = &kv.key
        {
            match id.sym.as_ref() {
                "stack" => stack = true,
                "error" => error = true,
                "hasError" => has_error = true,
                _ => {}
            }
        }
    }
    (stack && error && has_error).then_some(&try_stmt.block)
}

fn stmt_string_literal(stmt: &Stmt) -> Option<(&Str, Span)> {
    let Stmt::Expr(ExprStmt { expr, span, .. }) = stmt else {
        return None;
    };
    let Expr::Lit(Lit::Str(s)) = &**expr else {
        return None;
    };
    Some((s, *span))
}

fn check_using_block_directive(stmts: &[Stmt], directive: Directive) -> bool {
    let Some(try_block) = get_using_try_block(stmts) else {
        return false;
    };
    let Some((str_lit, span)) = try_block.stmts.first().and_then(stmt_string_literal) else {
        return false;
    };
    let expected = directive.as_str();
    if str_lit.value == expected {
        return true;
    }
    let value = str_lit.value.to_string_lossy();
    if is_edit_distance_one(&value, expected) {
        emit_error(WorkflowErrorKind::MisspelledDirective {
            span,
            directive: value.into_owned(),
            expected,
        });
    }
    false
}

/// Checks if a function body contains `directive` (emitting misplaced/misspelled diagnostics).
pub fn has_directive_in_body(body: Option<&FunctionBody>, directive: Directive) -> bool {
    let Some(body) = body else {
        return false;
    };
    let expected = directive.as_str();
    let mut is_first = true;
    for stmt in &body.stmts {
        if let Some((str_lit, span)) = stmt_string_literal(stmt) {
            if str_lit.value == expected {
                if !is_first {
                    emit_error(WorkflowErrorKind::MisplacedDirective {
                        span,
                        directive: str_lit.value.to_string_lossy().into_owned(),
                        location: DirectiveLocation::FunctionBody,
                    });
                }
                return true;
            }
            let value = str_lit.value.to_string_lossy();
            if is_edit_distance_one(&value, expected) {
                emit_error(WorkflowErrorKind::MisspelledDirective {
                    span,
                    directive: value.into_owned(),
                    expected,
                });
            }
        }
        is_first = false;
    }
    check_using_block_directive(&body.stmts, directive)
}

/// Checks if an arrow function body has `directive` as its first statement (or in a `using` block).
pub fn has_directive_in_arrow(body: &ArrowFunctionBody, directive: Directive) -> bool {
    let ArrowFunctionBody::FunctionBody(block) = body else {
        return false;
    };
    let expected = directive.as_str();
    if let Some((str_lit, _)) = block.stmts.first().and_then(stmt_string_literal) {
        if str_lit.value == expected {
            return true;
        }
        return false;
    }
    check_using_block_directive(&block.stmts, directive)
}

/// Removes `directive` from the top of `stmts` (or from a lowered `using` try-block).
pub fn remove_directive_from_stmts(stmts: &mut Vec<Stmt>, directive: Directive) {
    let expected = directive.as_str();
    if let Some((str_lit, _)) = stmts.first().and_then(stmt_string_literal)
        && str_lit.value == expected
    {
        stmts.remove(0);
        return;
    }
    if get_using_try_block(stmts).is_some()
        && let Stmt::Try(try_stmt) = &mut stmts[1]
        && let Some((str_lit, _)) = try_stmt.block.stmts.first().and_then(stmt_string_literal)
        && str_lit.value == expected
    {
        try_stmt.block.stmts.remove(0);
    }
}

pub fn remove_directive_in_body(body: &mut Option<FunctionBody>, directive: Directive) {
    if let Some(block) = body {
        remove_directive_from_stmts(&mut block.stmts, directive);
    }
}

pub fn remove_directive_in_arrow(body: &mut ArrowFunctionBody, directive: Directive) {
    if let ArrowFunctionBody::FunctionBody(block) = body {
        remove_directive_from_stmts(&mut block.stmts, directive);
    }
}

/// Checks if a module has a top-level `directive` (validating placement, conflicts, and typos).
pub fn check_module_directive(items: &[ModuleItem], directive: Directive) -> bool {
    let expected = directive.as_str();
    let other = directive.other().as_str();
    let mut found = false;
    let mut is_first = true;

    for item in items {
        match item {
            ModuleItem::Stmt(stmt) if stmt_string_literal(stmt).is_some() => {
                let (str_lit, span) = stmt_string_literal(stmt).unwrap();
                let value = str_lit.value.to_string_lossy();
                if value == expected {
                    if !is_first {
                        emit_error(WorkflowErrorKind::MisplacedDirective {
                            span,
                            directive: value.into_owned(),
                            location: DirectiveLocation::Module,
                        });
                    } else {
                        found = true;
                    }
                } else if value == other {
                    if found {
                        emit_error(WorkflowErrorKind::MisplacedDirective {
                            span,
                            directive: value.into_owned(),
                            location: DirectiveLocation::Module,
                        });
                    }
                } else if is_edit_distance_one(&value, expected) {
                    emit_error(WorkflowErrorKind::MisspelledDirective {
                        span,
                        directive: value.into_owned(),
                        expected,
                    });
                }
                if !found {
                    is_first = false;
                }
            }
            ModuleItem::ModuleDecl(ModuleDecl::Import(_)) => {
                if !found {
                    is_first = false;
                }
            }
            _ => is_first = false,
        }
    }

    found
}

/// Validates exports in a file with a top-level `"use step"` or `"use workflow"` directive.
pub fn validate_file_directive_export(item: &ModuleItem, directive: Directive) {
    let dir_str = directive.as_str();
    let err = |span: Span| {
        emit_error(WorkflowErrorKind::InvalidExport {
            span,
            directive: dir_str,
        });
    };

    match directive {
        Directive::Step => match item {
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export)) => match &export.decl {
                Decl::Fn(_)
                | Decl::TsInterface(_)
                | Decl::TsTypeAlias(_)
                | Decl::TsEnum(_)
                | Decl::TsModule(_) => {}
                Decl::Var(var_decl) => {
                    for decl in &var_decl.decls {
                        if !matches!(decl.init.as_deref(), Some(Expr::Fn(_) | Expr::Arrow(_))) {
                            err(export.span);
                        }
                    }
                }
                _ => err(export.span),
            },
            ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(named)) => {
                if named.src.is_some() || !named.specifiers.is_empty() {
                    err(named.span);
                }
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(default)) => match &default.decl {
                DefaultDecl::Fn(_) | DefaultDecl::TsInterfaceDecl(_) => {}
                _ => err(default.span),
            },
            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(expr)) => {
                if !matches!(&*expr.expr, Expr::Fn(_) | Expr::Arrow(_)) {
                    err(expr.span);
                }
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportAll(export_all)) => err(export_all.span),
            _ => {}
        },
        Directive::Workflow => match item {
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export)) => match &export.decl {
                Decl::Fn(fn_decl) if !fn_decl.function.is_async => err(export.span),
                Decl::Var(var_decl) => {
                    for decl in &var_decl.decls {
                        if let Some(init) = decl.init.as_deref() {
                            let invalid = match init {
                                Expr::Fn(f) => !f.function.is_async,
                                Expr::Arrow(a) => !a.is_async,
                                Expr::Lit(_) => true,
                                _ => false,
                            };
                            if invalid {
                                err(export.span);
                            }
                        }
                    }
                }
                Decl::Class(_) | Decl::Using(_) => err(export.span),
                _ => {}
            },
            ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(named)) if named.src.is_some() => {
                err(named.span);
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(default)) => match &default.decl {
                DefaultDecl::Fn(f) if !f.function.is_async => err(default.span),
                DefaultDecl::Class(_) => err(default.span),
                _ => {}
            },
            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(expr)) => {
                let valid = match &*expr.expr {
                    Expr::Fn(f) => f.function.is_async,
                    Expr::Arrow(a) => a.is_async,
                    _ => false,
                };
                if !valid {
                    err(expr.span);
                }
            }
            ModuleItem::ModuleDecl(ModuleDecl::ExportAll(export_all)) => err(export_all.span),
            _ => {}
        },
    }
}

fn block_contains_use_step(body: Option<&FunctionBody>) -> bool {
    body.is_some_and(|b| {
        b.stmts
            .iter()
            .any(|s| stmt_string_literal(s).is_some_and(|(lit, _)| lit.value == "use step"))
    })
}

/// Detects whether any `"use step"` directive appears inside a nested function.
pub struct NestedStepDetector {
    depth: usize,
    found: bool,
}

impl NestedStepDetector {
    pub fn detect(program: &Program) -> bool {
        let mut d = Self {
            depth: 0,
            found: false,
        };
        program.visit_with(&mut d);
        d.found
    }

    fn check(&mut self, body: Option<&FunctionBody>) {
        if self.depth > 0 && block_contains_use_step(body) {
            self.found = true;
        }
    }
}

impl Visit for NestedStepDetector {
    noop_visit_type!();

    fn visit_function(&mut self, f: &Function) {
        if self.found {
            return;
        }
        self.check(f.body.as_ref());
        self.depth += 1;
        f.visit_children_with(self);
        self.depth -= 1;
    }

    fn visit_arrow_expr(&mut self, a: &ArrowExpr) {
        if self.found {
            return;
        }
        if let ArrowFunctionBody::FunctionBody(body) = &*a.body {
            self.check(Some(body));
        }
        self.depth += 1;
        a.visit_children_with(self);
        self.depth -= 1;
    }

    fn visit_getter_prop(&mut self, g: &GetterProp) {
        if self.found {
            return;
        }
        self.check(g.function.body.as_ref());
        self.depth += 1;
        g.key.visit_with(self);
        g.function.body.visit_with(self);
        self.depth -= 1;
    }

    fn visit_setter_prop(&mut self, s: &SetterProp) {
        s.key.visit_with(self);
        s.function.params.visit_with(self);
        s.function.body.visit_with(self);
    }
}

fn prop_name_has_tilde(name: &PropName) -> bool {
    match name {
        PropName::Ident(id) => id.sym.contains('~'),
        PropName::Str(s) => s.value.to_string_lossy().contains('~'),
        _ => false,
    }
}

/// Detects explicit step property names containing `~` that could collide with generated suffixes.
pub struct ExplicitTildeStepDetector {
    found: bool,
}

impl ExplicitTildeStepDetector {
    pub fn detect(program: &Program) -> bool {
        let mut d = Self { found: false };
        program.visit_with(&mut d);
        d.found
    }
}

impl Visit for ExplicitTildeStepDetector {
    noop_visit_type!();

    fn visit_key_value_prop(&mut self, prop: &KeyValueProp) {
        if self.found {
            return;
        }
        let has_step = match &*prop.value {
            Expr::Arrow(a) => match &*a.body {
                ArrowFunctionBody::FunctionBody(b) => block_contains_use_step(Some(b)),
                ArrowFunctionBody::Expr(_) => false,
            },
            Expr::Fn(f) => block_contains_use_step(f.function.body.as_ref()),
            _ => false,
        };
        if prop_name_has_tilde(&prop.key) && has_step {
            self.found = true;
        } else {
            prop.visit_children_with(self);
        }
    }

    fn visit_method_prop(&mut self, prop: &MethodProp) {
        if prop_name_has_tilde(&prop.key) && block_contains_use_step(prop.function.body.as_ref()) {
            self.found = true;
        } else if !self.found {
            prop.visit_children_with(self);
        }
    }

    fn visit_getter_prop(&mut self, prop: &GetterProp) {
        if prop_name_has_tilde(&prop.key) && block_contains_use_step(prop.function.body.as_ref()) {
            self.found = true;
        } else if !self.found {
            prop.key.visit_with(self);
            prop.function.body.visit_with(self);
        }
    }
}
