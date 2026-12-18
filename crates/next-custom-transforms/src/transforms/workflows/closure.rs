use std::collections::HashSet;

use swc_core::{
    common::SyntaxContext,
    ecma::{
        ast::*,
        utils::find_pat_ids,
        visit::{Visit, VisitMut, VisitMutWith, VisitWith, noop_visit_mut_type, noop_visit_type},
    },
};

/// Collects free (closure) variables referenced inside a nested step function.
///
/// Uses SWC's `Visit` trait to walk all expressions, statements, classes, and TS wrappers
/// while excluding parameters, local bindings, module imports/declarations, and JS globals.
pub struct ClosureVariableCollector {
    closure_vars: HashSet<String>,
    local_vars: HashSet<String>,
    params: HashSet<String>,
}

impl ClosureVariableCollector {
    fn new(module_imports: &HashSet<String>, module_declarations: &HashSet<String>) -> Self {
        let mut local_vars =
            HashSet::with_capacity(module_imports.len() + module_declarations.len());
        local_vars.extend(module_imports.iter().cloned());
        local_vars.extend(module_declarations.iter().cloned());
        Self {
            closure_vars: HashSet::new(),
            local_vars,
            params: HashSet::new(),
        }
    }

    pub fn collect_from_function(
        function: &Function,
        module_imports: &HashSet<String>,
        module_declarations: &HashSet<String>,
    ) -> Vec<String> {
        let mut c = Self::new(module_imports, module_declarations);
        for param in &function.params {
            c.add_params(&param.pat);
        }
        if let Some(body) = &function.body {
            body.visit_with(&mut c);
        }
        c.into_sorted()
    }

    pub fn collect_from_arrow(
        arrow: &ArrowExpr,
        module_imports: &HashSet<String>,
        module_declarations: &HashSet<String>,
    ) -> Vec<String> {
        let mut c = Self::new(module_imports, module_declarations);
        for param in &arrow.params {
            c.add_params(param);
        }
        arrow.body.visit_with(&mut c);
        c.into_sorted()
    }

    fn into_sorted(self) -> Vec<String> {
        let mut vars: Vec<String> = self.closure_vars.into_iter().collect();
        vars.sort();
        vars
    }

    fn add_params(&mut self, pat: &Pat) {
        let ids: Vec<Ident> = find_pat_ids(pat);
        for id in ids {
            self.params.insert(id.sym.to_string());
        }
    }

    fn add_locals(&mut self, pat: &Pat) {
        let ids: Vec<Ident> = find_pat_ids(pat);
        for id in ids {
            self.local_vars.insert(id.sym.to_string());
        }
    }

    fn record_ident(&mut self, ident: &Ident) {
        let name = ident.sym.as_str();
        if !self.params.contains(name)
            && !self.local_vars.contains(name)
            && !is_global_identifier(name)
        {
            self.closure_vars.insert(name.to_string());
        }
    }
    fn visit_for_head(&mut self, left: &ForHead, right: &Expr, body: &Stmt) {
        match left {
            ForHead::VarDecl(v) => {
                for d in &v.decls {
                    self.add_locals(&d.name);
                }
            }
            ForHead::Pat(pat) => {
                if let Pat::Ident(id) = &**pat {
                    self.record_ident(&id.id);
                }
            }
            _ => {}
        }
        right.visit_with(self);
        body.visit_with(self);
    }
}

impl Visit for ClosureVariableCollector {
    noop_visit_type!();

    fn visit_var_declarator(&mut self, decl: &VarDeclarator) {
        self.add_locals(&decl.name);
        if let Some(init) = &decl.init {
            init.visit_with(self);
        }
    }

    fn visit_fn_decl(&mut self, fn_decl: &FnDecl) {
        self.local_vars.insert(fn_decl.ident.sym.to_string());
        for param in &fn_decl.function.params {
            self.add_params(&param.pat);
        }
        if let Some(body) = &fn_decl.function.body {
            body.visit_with(self);
        }
    }

    fn visit_fn_expr(&mut self, fn_expr: &FnExpr) {
        if let Some(ident) = &fn_expr.ident {
            self.local_vars.insert(ident.sym.to_string());
        }
        for param in &fn_expr.function.params {
            self.add_params(&param.pat);
        }
        if let Some(body) = &fn_expr.function.body {
            body.visit_with(self);
        }
    }

    fn visit_arrow_expr(&mut self, arrow: &ArrowExpr) {
        for param in &arrow.params {
            self.add_locals(param);
        }
        arrow.body.visit_with(self);
    }

    fn visit_class_decl(&mut self, class_decl: &ClassDecl) {
        self.local_vars.insert(class_decl.ident.sym.to_string());
        class_decl.class.visit_with(self);
    }

    fn visit_class_expr(&mut self, class_expr: &ClassExpr) {
        class_expr.class.visit_with(self);
    }

    fn visit_class_method(&mut self, method: &ClassMethod) {
        for param in &method.function.params {
            self.add_params(&param.pat);
        }
        if let Some(body) = &method.function.body {
            body.visit_with(self);
        }
    }

    fn visit_constructor(&mut self, ctor: &Constructor) {
        for param in &ctor.params {
            match param {
                ParamOrTsParamProp::Param(p) => self.add_params(&p.pat),
                ParamOrTsParamProp::TsParamProp(ts_param) => match &ts_param.param {
                    TsParamPropParam::Ident(i) => {
                        self.local_vars.insert(i.id.sym.to_string());
                    }
                    TsParamPropParam::Assign(a) => {
                        self.add_locals(&a.left);
                        a.right.visit_with(self);
                    }
                },
            }
        }
        if let Some(body) = &ctor.body {
            body.visit_with(self);
        }
    }

    fn visit_method_prop(&mut self, method: &MethodProp) {
        for param in &method.function.params {
            self.add_params(&param.pat);
        }
        if let Some(body) = &method.function.body {
            body.visit_with(self);
        }
    }

    fn visit_setter_prop(&mut self, setter: &SetterProp) {
        for param in &setter.function.params {
            self.add_locals(&param.pat);
        }
        if let Some(body) = &setter.function.body {
            body.visit_with(self);
        }
    }

    fn visit_catch_clause(&mut self, catch: &CatchClause) {
        if let Some(param) = &catch.param {
            self.add_locals(param);
        }
        catch.body.visit_with(self);
    }

    fn visit_for_in_stmt(&mut self, stmt: &ForInStmt) {
        self.visit_for_head(&stmt.left, &stmt.right, &stmt.body);
    }

    fn visit_for_of_stmt(&mut self, stmt: &ForOfStmt) {
        self.visit_for_head(&stmt.left, &stmt.right, &stmt.body);
    }

    fn visit_labeled_stmt(&mut self, stmt: &LabeledStmt) {
        stmt.body.visit_with(self);
    }

    fn visit_member_expr(&mut self, member: &MemberExpr) {
        // Only visit `obj` (matching upstream behavior for computed/ident properties).
        member.obj.visit_with(self);
    }

    fn visit_key_value_prop(&mut self, kv: &KeyValueProp) {
        if let PropName::Computed(c) = &kv.key {
            c.expr.visit_with(self);
        }
        kv.value.visit_with(self);
    }

    fn visit_assign_prop(&mut self, prop: &AssignProp) {
        prop.value.visit_with(self);
    }

    fn visit_assign_expr(&mut self, assign: &AssignExpr) {
        assign.right.visit_with(self);
        if let AssignTarget::Simple(simple) = &assign.left {
            match simple {
                SimpleAssignTarget::Ident(ident) => self.record_ident(&ident.id),
                SimpleAssignTarget::Member(member) => member.obj.visit_with(self),
                _ => {}
            }
        }
    }

    fn visit_expr(&mut self, expr: &Expr) {
        match expr {
            Expr::Ident(ident) => self.record_ident(ident),
            Expr::JSXElement(_) | Expr::JSXFragment(_) => {}
            _ => expr.visit_children_with(self),
        }
    }

    fn visit_prop(&mut self, prop: &Prop) {
        match prop {
            Prop::Shorthand(ident) => self.record_ident(ident),
            _ => prop.visit_children_with(self),
        }
    }
}

/// Resets `SyntaxContext` of captured closure identifiers in a hoisted step body
/// so they bind to the injected `const { ... } = (function() { ... })()` destructuring.
pub struct ClosureVariableNormalizer<'a> {
    closure_vars: HashSet<&'a str>,
}

impl<'a> ClosureVariableNormalizer<'a> {
    pub fn normalize(closure_vars: &'a [String], body: &mut FunctionBody) {
        let mut normalizer = Self {
            closure_vars: closure_vars.iter().map(String::as_str).collect(),
        };
        body.visit_mut_with(&mut normalizer);
    }
}

impl VisitMut for ClosureVariableNormalizer<'_> {
    noop_visit_mut_type!();

    fn visit_mut_ident(&mut self, ident: &mut Ident) {
        if self.closure_vars.contains(ident.sym.as_str()) {
            *ident = Ident::new(ident.sym.clone(), ident.span, SyntaxContext::empty());
        }
    }

    fn visit_mut_function(&mut self, _: &mut Function) {}
    fn visit_mut_arrow_expr(&mut self, _: &mut ArrowExpr) {}

    fn visit_mut_getter_prop(&mut self, getter: &mut GetterProp) {
        getter.key.visit_mut_with(self);
        getter.function.body.visit_mut_with(self);
    }

    fn visit_mut_setter_prop(&mut self, setter: &mut SetterProp) {
        setter.key.visit_mut_with(self);
        setter.function.params.visit_mut_with(self);
        setter.function.body.visit_mut_with(self);
    }
}

/// Detects whether an arrow function references its lexical `this` (stopping at
/// non-arrow function / class member boundaries that bind their own `this`).
pub struct LexicalThisDetector {
    found: bool,
}

impl LexicalThisDetector {
    pub fn detect_in_arrow(arrow: &ArrowExpr) -> bool {
        let mut d = Self { found: false };
        for param in &arrow.params {
            param.visit_with(&mut d);
        }
        arrow.body.visit_with(&mut d);
        d.found
    }
}

impl Visit for LexicalThisDetector {
    noop_visit_type!();

    fn visit_this_expr(&mut self, _: &ThisExpr) {
        self.found = true;
    }

    fn visit_function(&mut self, _: &Function) {}
    fn visit_constructor(&mut self, _: &Constructor) {}
    fn visit_getter_prop(&mut self, _: &GetterProp) {}
    fn visit_setter_prop(&mut self, _: &SetterProp) {}
    fn visit_method_prop(&mut self, _: &MethodProp) {}
    fn visit_class_method(&mut self, _: &ClassMethod) {}
    fn visit_private_method(&mut self, _: &PrivateMethod) {}
    fn visit_static_block(&mut self, _: &StaticBlock) {}

    fn visit_class(&mut self, class: &Class) {
        if let Some(super_class) = &class.super_class {
            super_class.visit_with(self);
        }
        for member in &class.body {
            let key = match member {
                ClassMember::ClassProp(p) => Some(&p.key),
                ClassMember::Method(m) => Some(&m.key),
                ClassMember::Constructor(c) => Some(&c.key),
                _ => None,
            };
            if let Some(PropName::Computed(computed)) = key {
                computed.expr.visit_with(self);
            }
        }
    }
}

#[rustfmt::skip]
const KNOWN_GLOBALS: &[&str] = &[
    "AbortController", "AbortSignal", "Array", "ArrayBuffer", "Atomics", "BigInt",
    "BigInt64Array", "BigUint64Array", "Blob", "Boolean", "Buffer", "DataView", "Date", "Error",
    "Event", "EventTarget", "File", "Float32Array", "Float64Array", "FormData", "Headers",
    "Infinity", "Int16Array", "Int32Array", "Int8Array", "Intl", "JSON", "Map", "Math",
    "MessageChannel", "MessagePort", "NaN", "Number", "Object", "Promise", "Proxy",
    "ReadableStream", "ReferenceError", "Reflect", "RegExp", "Request", "Response", "Set",
    "SharedArrayBuffer", "String", "Symbol", "SyntaxError", "TextDecoder", "TextEncoder",
    "TransformStream", "TypeError", "URL", "URLSearchParams", "Uint16Array", "Uint32Array",
    "Uint8Array", "WeakMap", "WeakSet", "WebAssembly", "WritableStream", "__dirname",
    "__filename", "arguments", "atob", "btoa", "clearInterval", "clearTimeout", "console",
    "crypto", "decodeURI", "decodeURIComponent", "document", "encodeURI", "encodeURIComponent",
    "exports", "false", "fetch", "global", "globalThis", "isFinite", "isNaN", "module",
    "navigator", "null", "parseFloat", "parseInt", "performance", "process", "queueMicrotask",
    "require", "setInterval", "setTimeout", "structuredClone", "true", "undefined", "window",
];

pub fn is_global_identifier(name: &str) -> bool {
    KNOWN_GLOBALS.binary_search(&name).is_ok()
}

#[cfg(test)]
mod tests {
    use super::KNOWN_GLOBALS;

    #[test]
    fn known_globals_is_sorted() {
        assert!(KNOWN_GLOBALS.windows(2).all(|w| w[0] < w[1]));
    }
}
