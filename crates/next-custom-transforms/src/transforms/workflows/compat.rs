//! AST compatibility helpers for `swc_core` function/arrow/accessor bodies.

use swc_core::{
    common::{Span, SyntaxContext},
    ecma::{
        ast::*,
        visit::{Visit, VisitMut, VisitMutWith, VisitWith},
    },
};

/// The body of a function or a block-bodied arrow.
pub type FnBody = FunctionBody;

/// An arrow function's body: a block or an expression.
pub type ArrowBody = ArrowFunctionBody;

/// A function body.
pub fn fn_body(span: Span, _ctxt: SyntaxContext, stmts: Vec<Stmt>) -> FnBody {
    FunctionBody { span, stmts }
}

/// A getter's body, `get x() { <body> }`.
pub fn getter_body(getter: &GetterProp) -> &Option<FnBody> {
    &getter.function.body
}

pub fn getter_body_mut(getter: &mut GetterProp) -> &mut Option<FnBody> {
    &mut getter.function.body
}

/// A setter's body, `set x(v) { <body> }`.
pub fn setter_body(setter: &SetterProp) -> &Option<FnBody> {
    &setter.function.body
}

/// A setter's parameter, `set x(<param>) {}`.
pub fn setter_param(setter: &SetterProp) -> Option<&Pat> {
    setter.function.params.first().map(|param| &param.pat)
}

pub fn visit_getter_children<V: Visit + ?Sized>(getter: &GetterProp, v: &mut V) {
    getter.key.visit_with(v);
    getter.function.return_type.visit_with(v);
    getter.function.body.visit_with(v);
}

pub fn visit_setter_children<V: Visit + ?Sized>(setter: &SetterProp, v: &mut V) {
    setter.key.visit_with(v);
    setter.function.this_param.visit_with(v);
    for param in &setter.function.params {
        param.pat.visit_with(v);
    }
    setter.function.body.visit_with(v);
}

pub fn visit_mut_getter_children<V: VisitMut + ?Sized>(getter: &mut GetterProp, v: &mut V) {
    getter.key.visit_mut_with(v);
    getter.function.return_type.visit_mut_with(v);
    getter.function.body.visit_mut_with(v);
}

pub fn visit_mut_setter_children<V: VisitMut + ?Sized>(setter: &mut SetterProp, v: &mut V) {
    setter.key.visit_mut_with(v);
    setter.function.this_param.visit_mut_with(v);
    for param in &mut setter.function.params {
        param.pat.visit_mut_with(v);
    }
    setter.function.body.visit_mut_with(v);
}

/// A statement list that is either a block or a function body.
pub trait Stmts {
    fn stmts(&self) -> &Vec<Stmt>;
}
impl Stmts for BlockStmt {
    fn stmts(&self) -> &Vec<Stmt> {
        &self.stmts
    }
}
impl Stmts for FunctionBody {
    fn stmts(&self) -> &Vec<Stmt> {
        &self.stmts
    }
}
