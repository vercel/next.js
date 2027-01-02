use swc_core::{
    common::{BytePos, Mark},
    ecma::{
        ast::{
            AssignExpr, AssignOp, AssignTarget, CallExpr, Callee, Expr, ExprStmt, Ident, Lit,
            MemberExpr, MemberProp, ModuleItem, ObjectLit, Program, Prop, PropOrSpread,
            SimpleAssignTarget, Stmt,
        },
        utils::prop_name_eq,
        visit::{Visit, VisitWith},
    },
};
use turbo_rcstr::RcStr;

use crate::utils::unparen;

/// True if `prop` is the non-computed member property `.<name>`.
fn prop_is(prop: &MemberProp, name: &str) -> bool {
    matches!(prop, MemberProp::Ident(i) if i.sym.as_ref() == name)
}

/// True if `identifier` is the named, unshadowed module-scope (unresolved)
/// binding — e.g. the real CommonJS `module`/`exports`/`require`, not a local
/// shadow. Prevents `let exports = {}; exports.foo = 'a'` from being treated as
/// a write to the global `exports`.
pub(crate) fn is_global(identifier: &Ident, name: &str, unresolved_mark: Mark) -> bool {
    identifier.ctxt.outer() == unresolved_mark && identifier.sym.as_ref() == name
}

/// `module.exports` (the real, unshadowed `module` binding).
pub(crate) fn is_module_dot_exports(member: &MemberExpr, unresolved_mark: Mark) -> bool {
    matches!(unparen(&member.obj), Expr::Ident(o) if is_global(o, "module", unresolved_mark))
        && prop_is(&member.prop, "exports")
}

/// Whether `expr` is the real (unshadowed) `exports` or `module.exports`.
pub(crate) fn is_exports_object(expr: &Expr, unresolved_mark: Mark) -> bool {
    match unparen(expr) {
        Expr::Ident(o) => is_global(o, "exports", unresolved_mark),
        Expr::Member(inner) => is_module_dot_exports(inner, unresolved_mark),
        _ => false,
    }
}

/// `module.exports` or a property chain rooted at it (`module.exports.a.b`).
pub(crate) fn is_module_exports_chain(expr: &Expr, unresolved_mark: Mark) -> bool {
    match unparen(expr) {
        Expr::Member(m) => {
            is_module_dot_exports(m, unresolved_mark)
                || is_module_exports_chain(&m.obj, unresolved_mark)
        }
        _ => false,
    }
}

/// The exported name and descriptor of `Object.defineProperty(exports, "<name>", { … })` —
/// the shape transpilers emit for named exports and the `__esModule` marker.
pub(crate) fn as_exports_define_property(
    call: &CallExpr,
    unresolved_mark: Mark,
) -> Option<(RcStr, &ObjectLit)> {
    let Callee::Expr(callee) = &call.callee else {
        return None;
    };
    let Expr::Member(member) = unparen(callee) else {
        return None;
    };
    let Expr::Ident(obj) = unparen(&member.obj) else {
        return None;
    };
    if !is_global(obj, "Object", unresolved_mark) || !prop_is(&member.prop, "defineProperty") {
        return None;
    }
    let [target, name, descriptor] = &call.args[..] else {
        return None;
    };
    if target.spread.is_some() || name.spread.is_some() || descriptor.spread.is_some() {
        return None;
    }
    if !is_exports_object(&target.expr, unresolved_mark) {
        return None;
    }
    let Expr::Lit(Lit::Str(name)) = unparen(&name.expr) else {
        return None;
    };
    let Expr::Object(descriptor) = unparen(&descriptor.expr) else {
        return None;
    };
    Some((
        RcStr::from(name.value.to_string_lossy().into_owned()),
        descriptor,
    ))
}

/// Whether the `Object.defineProperty` descriptor sets `value: true` (the
/// `__esModule` interop marker).
pub(crate) fn define_property_sets_es_module(call: &CallExpr) -> bool {
    let Some(descriptor) = call.args.get(2) else {
        return false;
    };
    let Expr::Object(descriptor) = unparen(&descriptor.expr) else {
        return false;
    };
    descriptor.props.iter().any(|prop| {
        matches!(prop, PropOrSpread::Prop(prop)
            if matches!(&**prop, Prop::KeyValue(kv)
                if prop_name_eq(&kv.key, "value")
                    && matches!(unparen(&kv.value), Expr::Lit(Lit::Bool(b)) if b.value)))
    })
}

/// The object literal of a `module.exports = { … }` whole-exports assignment,
/// whose properties are the module's named exports.
pub(crate) fn as_module_exports_object_literal(
    n: &AssignExpr,
    unresolved_mark: Mark,
) -> Option<&ObjectLit> {
    if n.op != AssignOp::Assign {
        return None;
    }
    let AssignTarget::Simple(SimpleAssignTarget::Member(member)) = &n.left else {
        return None;
    };
    if !is_module_dot_exports(member, unresolved_mark) {
        return None;
    }
    match unparen(&n.right) {
        Expr::Object(obj) => Some(obj),
        _ => None,
    }
}

/// Whether `member` writes the module's own CommonJS exports: `exports.<x>`,
/// `module.exports`, or `module.exports.<x>`.
pub(crate) fn is_cjs_export_member(member: &MemberExpr, unresolved_mark: Mark) -> bool {
    match unparen(&member.obj) {
        // `exports.<anything>`, or `module.exports`
        Expr::Ident(obj) => {
            is_global(obj, "exports", unresolved_mark)
                || is_module_dot_exports(member, unresolved_mark)
        }
        // `module.exports.<anything>`
        Expr::Member(inner) => is_cjs_export_member(inner, unresolved_mark),
        _ => false,
    }
}

/// A `module.exports = require("…")` statement of a module that forwards another module's
/// exports, see [`as_forwarding_module`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ForwardingRequire {
    /// The start of the `require("…")` call.
    pub call: BytePos,
    /// The `if` statements around the statement, outermost first: the start of each, and whether
    /// the statement is in its consequent (`true`) or its alternate (`false`).
    pub branches: Vec<(BytePos, bool)>,
}

/// The `module.exports = require("<literal>")` statements of a module that does nothing but
/// forward another module's exports, like `react/index.js`:
///
/// ```js
/// 'use strict';
/// if (process.env.NODE_ENV === 'production') {
///   module.exports = require('./cjs/react.production.js');
/// } else {
///   module.exports = require('./cjs/react.development.js');
/// }
/// ```
///
/// The top level may only consist of directives, those statements (with the real, unshadowed
/// `module` and `require`), and `if`/`else` statements around them whose tests can't have side
/// effects. Which statement runs is decided later, from how the tests evaluate. Returns `None` for
/// any other module.
pub(crate) fn as_forwarding_module(
    program: &Program,
    unresolved_mark: Mark,
) -> Option<Vec<ForwardingRequire>> {
    let mut forwards = Vec::new();
    let mut in_prologue = true;
    let mut visit = |stmt: &Stmt| -> Option<()> {
        // A directive prologue is a run of string literal statements at the start.
        if in_prologue
            && let Stmt::Expr(ExprStmt { expr, .. }) = stmt
            && let Expr::Lit(Lit::Str(_)) = &**expr
        {
            return Some(());
        }
        in_prologue = false;
        collect_forwarding_stmt(stmt, unresolved_mark, &mut Vec::new(), &mut forwards)
    };
    match program {
        Program::Script(script) => {
            for stmt in &script.body {
                visit(stmt)?;
            }
        }
        Program::Module(module) => {
            for item in &module.body {
                let ModuleItem::Stmt(stmt) = item else {
                    return None;
                };
                visit(stmt)?;
            }
        }
    }
    (!forwards.is_empty()).then_some(forwards)
}

fn collect_forwarding_stmt(
    stmt: &Stmt,
    unresolved_mark: Mark,
    branches: &mut Vec<(BytePos, bool)>,
    forwards: &mut Vec<ForwardingRequire>,
) -> Option<()> {
    match stmt {
        Stmt::Empty(_) => Some(()),
        Stmt::Block(block) => {
            for stmt in &block.stmts {
                collect_forwarding_stmt(stmt, unresolved_mark, branches, forwards)?;
            }
            Some(())
        }
        Stmt::If(if_stmt) => {
            if may_have_side_effects(&if_stmt.test) {
                return None;
            }
            let start = if_stmt.span.lo;
            branches.push((start, true));
            let cons = collect_forwarding_stmt(&if_stmt.cons, unresolved_mark, branches, forwards);
            branches.pop();
            cons?;
            if let Some(alt) = &if_stmt.alt {
                branches.push((start, false));
                let alt = collect_forwarding_stmt(alt, unresolved_mark, branches, forwards);
                branches.pop();
                alt?;
            }
            Some(())
        }
        Stmt::Expr(ExprStmt { expr, .. }) => {
            let Expr::Assign(assign) = unparen(expr) else {
                return None;
            };
            if assign.op != AssignOp::Assign {
                return None;
            }
            let AssignTarget::Simple(SimpleAssignTarget::Member(member)) = &assign.left else {
                return None;
            };
            if !is_module_dot_exports(member, unresolved_mark) {
                return None;
            }
            let call = as_literal_require_call(&assign.right, unresolved_mark)?;
            forwards.push(ForwardingRequire {
                call: call.span.lo,
                branches: branches.clone(),
            });
            Some(())
        }
        _ => None,
    }
}

/// `require("<literal>")` with the real, unshadowed `require`.
fn as_literal_require_call(expr: &Expr, unresolved_mark: Mark) -> Option<&CallExpr> {
    let Expr::Call(call) = unparen(expr) else {
        return None;
    };
    let Callee::Expr(callee) = &call.callee else {
        return None;
    };
    let Expr::Ident(callee) = unparen(callee) else {
        return None;
    };
    if !is_global(callee, "require", unresolved_mark) {
        return None;
    }
    let [arg] = &call.args[..] else {
        return None;
    };
    if arg.spread.is_some() || !matches!(unparen(&arg.expr), Expr::Lit(Lit::Str(_))) {
        return None;
    }
    Some(call)
}

/// Conservatively, whether evaluating `expr` could have side effects: anything that calls code,
/// assigns, or suspends. Reads, like `process.env.NODE_ENV`, are allowed.
fn may_have_side_effects(expr: &Expr) -> bool {
    struct Finder(bool);
    impl Visit for Finder {
        fn visit_expr(&mut self, expr: &Expr) {
            match expr {
                Expr::Call(_)
                | Expr::New(_)
                | Expr::Assign(_)
                | Expr::Update(_)
                | Expr::Await(_)
                | Expr::Yield(_)
                | Expr::TaggedTpl(_)
                | Expr::Fn(_)
                | Expr::Arrow(_)
                | Expr::Class(_) => self.0 = true,
                // `delete` writes.
                Expr::Unary(unary) if unary.op == swc_core::ecma::ast::UnaryOp::Delete => {
                    self.0 = true
                }
                _ => expr.visit_children_with(self),
            }
        }
    }
    let mut finder = Finder(false);
    expr.visit_with(&mut finder);
    finder.0
}
