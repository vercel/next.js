use std::collections::HashSet;

use swc_core::{
    common::Span,
    ecma::{
        ast::*,
        visit::{Visit, VisitWith, noop_visit_type},
    },
};

/// Eliminates private class members (JS `#foo` and TS `private foo`) that are no longer
/// transitively referenced after stripping `"use step"` methods in workflow mode.
pub struct ClassMemberRefCollector {
    referenced: HashSet<String>,
    ts_private_names: HashSet<String>,
}

impl ClassMemberRefCollector {
    pub fn retain_referenced_private_members(body: &mut Vec<ClassMember>) {
        let referenced = Self::collect(body);
        body.retain(|m| Self::private_member_name(m).is_none_or(|name| referenced.contains(&name)));
    }

    fn collect(body: &[ClassMember]) -> HashSet<String> {
        let ts_private_names = body
            .iter()
            .filter_map(|m| match m {
                ClassMember::Method(m) if m.accessibility == Some(Accessibility::Private) => {
                    prop_name_str(&m.key)
                }
                ClassMember::ClassProp(p) if p.accessibility == Some(Accessibility::Private) => {
                    prop_name_str(&p.key)
                }
                _ => None,
            })
            .collect();

        let mut collector = Self {
            referenced: HashSet::new(),
            ts_private_names,
        };
        for member in body {
            if !Self::is_private_member(member) {
                member.visit_with(&mut collector);
            }
        }
        loop {
            let prev = collector.referenced.len();
            for member in body {
                if let Some(name) = Self::private_member_name(member)
                    && collector.referenced.contains(&name)
                {
                    match member {
                        ClassMember::PrivateMethod(m) => m.function.body.visit_with(&mut collector),
                        ClassMember::PrivateProp(p) => p.value.visit_with(&mut collector),
                        ClassMember::Method(m) => m.function.body.visit_with(&mut collector),
                        ClassMember::ClassProp(p) => p.value.visit_with(&mut collector),
                        _ => {}
                    }
                }
            }
            if collector.referenced.len() == prev {
                break;
            }
        }
        collector.referenced
    }

    fn is_private_member(member: &ClassMember) -> bool {
        matches!(
            member,
            ClassMember::PrivateMethod(_) | ClassMember::PrivateProp(_)
        ) || matches!(member, ClassMember::Method(m) if m.accessibility == Some(Accessibility::Private))
            || matches!(member, ClassMember::ClassProp(p) if p.accessibility == Some(Accessibility::Private))
    }

    fn private_member_name(member: &ClassMember) -> Option<String> {
        match member {
            ClassMember::PrivateMethod(m) => Some(format!("#{}", m.key.name)),
            ClassMember::PrivateProp(p) => Some(format!("#{}", p.key.name)),
            ClassMember::Method(m) if m.accessibility == Some(Accessibility::Private) => {
                prop_name_str(&m.key)
            }
            ClassMember::ClassProp(p) if p.accessibility == Some(Accessibility::Private) => {
                prop_name_str(&p.key)
            }
            _ => None,
        }
    }
}

impl Visit for ClassMemberRefCollector {
    noop_visit_type!();

    fn visit_member_expr(&mut self, expr: &MemberExpr) {
        match &expr.prop {
            MemberProp::PrivateName(name) => {
                self.referenced.insert(format!("#{}", name.name));
            }
            MemberProp::Ident(ident) => {
                let name = ident.sym.to_string();
                if matches!(&*expr.obj, Expr::This(_)) || self.ts_private_names.contains(&name) {
                    self.referenced.insert(name);
                }
            }
            _ => {}
        }
        expr.visit_children_with(self);
    }
}

fn prop_name_str(key: &PropName) -> Option<String> {
    match key {
        PropName::Ident(i) => Some(i.sym.to_string()),
        PropName::Str(s) => Some(s.value.to_string_lossy().to_string()),
        _ => None,
    }
}

/// Collects referenced identifiers across a transformed module without cloning the AST.
struct UsageCollector<'a> {
    used: HashSet<String>,
    step_names: &'a HashSet<String>,
    analyze_step_bodies: bool,
    current_fn: Option<String>,
}

impl<'a> UsageCollector<'a> {
    fn collect(
        items: &[ModuleItem],
        step_names: &'a HashSet<String>,
        analyze_step_bodies: bool,
    ) -> HashSet<String> {
        let mut collector = Self {
            used: HashSet::new(),
            step_names,
            analyze_step_bodies,
            current_fn: None,
        };
        // Mark exported bindings as used (except step functions whose bodies may be stripped).
        for item in items {
            if let ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export)) = item {
                match &export.decl {
                    Decl::Fn(f) if !step_names.contains(f.ident.sym.as_str()) => {
                        collector.used.insert(f.ident.sym.to_string());
                    }
                    Decl::Var(v) => {
                        for d in &v.decls {
                            if let Pat::Ident(b) = &d.name {
                                collector.used.insert(b.id.sym.to_string());
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        for item in items {
            item.visit_with(&mut collector);
        }
        collector.used
    }

    /// Visits default-value initializers and computed keys in a binding pattern
    /// without marking the binding names themselves as used.
    fn visit_pat_defaults(&mut self, pat: &Pat) {
        match pat {
            Pat::Ident(_) | Pat::Invalid(_) => {}
            Pat::Array(arr) => {
                for elem in arr.elems.iter().flatten() {
                    self.visit_pat_defaults(elem);
                }
            }
            Pat::Object(obj) => {
                for prop in &obj.props {
                    match prop {
                        ObjectPatProp::KeyValue(kv) => {
                            if let PropName::Computed(c) = &kv.key {
                                c.expr.visit_with(self);
                            }
                            self.visit_pat_defaults(&kv.value);
                        }
                        ObjectPatProp::Assign(assign) => {
                            if let Some(v) = &assign.value {
                                v.visit_with(self);
                            }
                        }
                        ObjectPatProp::Rest(rest) => self.visit_pat_defaults(&rest.arg),
                    }
                }
            }
            Pat::Assign(assign) => {
                self.visit_pat_defaults(&assign.left);
                assign.right.visit_with(self);
            }
            Pat::Rest(rest) => self.visit_pat_defaults(&rest.arg),
            Pat::Expr(expr) => expr.visit_with(self),
        }
    }
}

impl Visit for UsageCollector<'_> {
    noop_visit_type!();

    fn visit_module_item(&mut self, item: &ModuleItem) {
        if !matches!(item, ModuleItem::ModuleDecl(ModuleDecl::Import(_))) {
            item.visit_children_with(self);
        }
    }

    fn visit_fn_decl(&mut self, fn_decl: &FnDecl) {
        let fn_name = fn_decl.ident.sym.to_string();
        if self.step_names.contains(&fn_name) && !self.analyze_step_bodies {
            return;
        }
        let prev = self.current_fn.replace(fn_name);
        for param in &fn_decl.function.params {
            param.visit_with(self);
        }
        if let Some(body) = &fn_decl.function.body {
            body.visit_with(self);
        }
        self.current_fn = prev;
    }

    fn visit_call_expr(&mut self, call: &CallExpr) {
        if let Callee::Expr(expr) = &call.callee
            && let Expr::Ident(id) = &**expr
        {
            self.used.insert(id.sym.to_string());
        }
        call.visit_children_with(self);
    }

    fn visit_ident(&mut self, ident: &Ident) {
        let name = ident.sym.as_str();
        if self.current_fn.as_deref() != Some(name) {
            self.used.insert(name.to_string());
        }
    }

    fn visit_export_decl(&mut self, export: &ExportDecl) {
        match &export.decl {
            Decl::Fn(fn_decl) => self.visit_fn_decl(fn_decl),
            Decl::Var(var_decl) => {
                for decl in &var_decl.decls {
                    self.visit_var_declarator(decl);
                }
            }
            _ => export.visit_children_with(self),
        }
    }

    fn visit_var_declarator(&mut self, decl: &VarDeclarator) {
        if let (Pat::Ident(b), Some(init)) = (&decl.name, decl.init.as_deref())
            && matches!(init, Expr::Fn(_) | Expr::Arrow(_))
            && self.step_names.contains(b.id.sym.as_str())
            && !self.analyze_step_bodies
        {
            return;
        }
        self.visit_pat_defaults(&decl.name);
        if let Some(init) = &decl.init {
            init.visit_with(self);
        }
    }
}

fn contains_registered_class_expr(var_decl: &VarDecl, spans: &HashSet<Span>) -> bool {
    if spans.is_empty() {
        return false;
    }
    struct Finder<'a> {
        spans: &'a HashSet<Span>,
        found: bool,
    }
    impl Visit for Finder<'_> {
        noop_visit_type!();
        fn visit_class(&mut self, class: &Class) {
            if self.spans.contains(&class.span) {
                self.found = true;
            } else {
                class.visit_children_with(self);
            }
        }
    }
    let mut finder = Finder {
        spans,
        found: false,
    };
    var_decl.visit_with(&mut finder);
    finder.found
}

fn is_binding_unused(
    name: &str,
    used: &HashSet<String>,
    step_names: &HashSet<String>,
    workflow_names: &HashSet<String>,
) -> bool {
    !used.contains(name) && !step_names.contains(name) && !workflow_names.contains(name)
}

fn all_pat_bindings_unused(
    pat: &Pat,
    used: &HashSet<String>,
    step_names: &HashSet<String>,
    workflow_names: &HashSet<String>,
) -> bool {
    match pat {
        Pat::Ident(b) => is_binding_unused(b.id.sym.as_str(), used, step_names, workflow_names),
        Pat::Array(arr) => arr.elems.iter().all(|e| {
            e.as_ref()
                .is_none_or(|p| all_pat_bindings_unused(p, used, step_names, workflow_names))
        }),
        Pat::Object(obj) => obj.props.iter().all(|prop| match prop {
            ObjectPatProp::KeyValue(kv) => {
                all_pat_bindings_unused(&kv.value, used, step_names, workflow_names)
            }
            ObjectPatProp::Assign(assign) => {
                is_binding_unused(assign.key.sym.as_str(), used, step_names, workflow_names)
            }
            ObjectPatProp::Rest(rest) => matches!(&*rest.arg, Pat::Ident(b) if is_binding_unused(b.id.sym.as_str(), used, step_names, workflow_names)),
        }),
        _ => false,
    }
}

/// Iteratively removes unused local declarations, pure expression statements, and imports.
pub fn remove_dead_code(
    items: &mut Vec<ModuleItem>,
    step_names: &HashSet<String>,
    workflow_names: &HashSet<String>,
    registered_class_expr_spans: &HashSet<Span>,
    analyze_step_bodies: bool,
) {
    loop {
        let used = UsageCollector::collect(items, step_names, analyze_step_bodies);
        let prev_len = items.len();
        let mut modified_imports = false;

        items.retain_mut(|item| match item {
            ModuleItem::Stmt(Stmt::Decl(Decl::Fn(f))) => {
                !is_binding_unused(f.ident.sym.as_str(), &used, step_names, workflow_names)
            }
            ModuleItem::Stmt(Stmt::Decl(Decl::Var(v))) => {
                if contains_registered_class_expr(v, registered_class_expr_spans) {
                    return true;
                }
                !v.decls
                    .iter()
                    .all(|d| all_pat_bindings_unused(&d.name, &used, step_names, workflow_names))
            }
            ModuleItem::Stmt(Stmt::Expr(expr_stmt)) => match &*expr_stmt.expr {
                Expr::Ident(_) => false,
                Expr::Lit(Lit::Str(_)) => true,
                Expr::Lit(_) => false,
                _ => true,
            },
            ModuleItem::Stmt(Stmt::Empty(_)) => false,
            ModuleItem::ModuleDecl(ModuleDecl::Import(import_decl)) => {
                let before = import_decl.specifiers.len();
                import_decl.specifiers.retain(|spec| {
                    let local = match spec {
                        ImportSpecifier::Named(n) => n.local.sym.as_str(),
                        ImportSpecifier::Default(d) => d.local.sym.as_str(),
                        ImportSpecifier::Namespace(ns) => ns.local.sym.as_str(),
                    };
                    used.contains(local)
                });
                if import_decl.specifiers.is_empty() {
                    return false;
                }
                if import_decl.specifiers.len() != before {
                    modified_imports = true;
                }
                true
            }
            _ => true,
        });

        if items.len() == prev_len && !modified_imports {
            break;
        }
    }
}
