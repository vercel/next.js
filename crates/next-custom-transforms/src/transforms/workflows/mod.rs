mod closure;
mod codegen;
mod dce;
mod directives;
mod manifest;
mod naming;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use closure::{ClosureVariableCollector, ClosureVariableNormalizer, LexicalThisDetector};
use directives::{
    Directive, ExplicitTildeStepDetector, NestedStepDetector, WorkflowErrorKind,
    check_module_directive, emit_error, has_directive_in_arrow, has_directive_in_body,
    remove_directive_in_arrow, remove_directive_in_body, validate_file_directive_export,
};
pub use manifest::{
    ClassManifestEntry, StepManifestEntry, WorkflowManifestEntry, WorkflowModuleManifest,
    may_contain_workflow_syntax, parse_workflow_manifest,
};
use serde::Deserialize;
use swc_core::{
    common::{DUMMY_SP, Span, Spanned, SyntaxContext, errors::HANDLER},
    ecma::{
        ast::*,
        utils::find_pat_ids,
        visit::{VisitMut, VisitMutWith, noop_visit_mut_type},
    },
};

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum TransformMode {
    #[default]
    Step,
    Workflow,
}

#[derive(Debug, Clone)]
struct PendingClassExpr {
    name: String,
    ident_to_insert: Option<String>,
    name_to_define: Option<String>,
    has_custom_serialization: bool,
}

#[derive(Debug)]
struct HoistedNestedStep {
    local_name: String,
    fn_expr: FnExpr,
    span: Span,
    closure_vars: Vec<String>,
    was_arrow: bool,
    parent_name: String,
    references_lexical_this: bool,
}

#[derive(Debug)]
struct ObjectPropStep {
    parent_var: String,
    prop_key: String,
    fn_expr: FnExpr,
    workflow_name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClassStepKind {
    StaticMethod,
    InstanceMethod,
    InstanceGetter,
    StaticGetter,
}

const CLASS_STEP_ORDER: [ClassStepKind; 4] = [
    ClassStepKind::StaticMethod,
    ClassStepKind::InstanceMethod,
    ClassStepKind::InstanceGetter,
    ClassStepKind::StaticGetter,
];

#[derive(Debug)]
struct ClassStepMember {
    class_name: String,
    member_name: String,
    step_id: String,
    kind: ClassStepKind,
}

#[derive(Debug)]
struct ClassWorkflowMember {
    class_name: String,
    member_name: String,
    workflow_id: String,
}

#[derive(Debug, Default)]
pub struct StepTransform {
    mode: TransformMode,
    filename: String,
    module_specifier: Option<String>,

    has_file_step_directive: bool,
    has_file_workflow_directive: bool,

    step_function_names: HashSet<String>,
    workflow_function_names: HashSet<String>,
    workflow_export_to_const_name: HashMap<String, String>,
    registered_functions: HashSet<String>,

    in_module_level: bool,
    in_step_function: bool,
    in_workflow_function: bool,
    current_workflow_function_name: Option<String>,
    current_parent_function_name: Option<String>,

    step_functions_needing_id: Vec<(String, Span)>,
    default_exports_to_replace: Vec<(String, Expr)>,
    default_workflow_exports: Vec<(String, Expr, Span)>,
    default_class_exports: Vec<(String, ClassExpr)>,

    declared_identifiers: HashSet<String>,
    module_imports: HashSet<String>,

    object_property_step_functions: Vec<ObjectPropStep>,
    nested_step_functions: Vec<HoistedNestedStep>,
    anonymous_fn_counter: usize,
    object_property_workflow_conversions: Vec<(String, String, String)>,

    nested_step_local_names: HashSet<String>,
    nested_step_full_names: HashSet<String>,
    claimed_step_names: HashSet<String>,
    reserved_step_names: HashSet<String>,
    step_mode_step_names: HashMap<(u32, u32), String>,
    step_name_assignments: Vec<(u32, u32, String)>,
    module_level_step_names: HashSet<String>,
    hoisted_step_bindings: HashSet<String>,
    object_property_step_bindings: HashMap<(String, String, String), String>,

    current_class_name: Option<String>,
    current_class_binding_name: Option<String>,
    current_class_binding_from_key: bool,
    pending_class_expr_registration: Option<PendingClassExpr>,
    current_class_is_nested: bool,
    anonymous_class_counter: usize,

    /// In Step mode: class step/getter registrations. In Workflow mode: methods/getters to strip.
    class_step_members: Vec<ClassStepMember>,
    static_method_workflow_registrations: Vec<ClassWorkflowMember>,
    getter_workflow_proxy_hoists: Vec<(String, String)>,

    classes_needing_serialization: HashSet<String>,
    serialization_symbol_identifiers: HashMap<String, &'static str>,
    require_namespace_identifiers: HashSet<String>,
    classes_for_manifest: HashSet<String>,
    registered_class_expr_spans: HashSet<Span>,
}

impl StepTransform {
    pub fn new(mode: TransformMode, filename: String, module_specifier: Option<String>) -> Self {
        Self {
            mode,
            filename,
            module_specifier,
            in_module_level: true,
            ..Default::default()
        }
    }

    #[doc(hidden)]
    pub fn step_name_assignments(&self) -> &[(u32, u32, String)] {
        &self.step_name_assignments
    }

    // -------------------------------------------------------------------------
    // ID & Naming
    // -------------------------------------------------------------------------

    fn module_path(&self) -> String {
        naming::get_module_path(self.module_specifier.as_deref(), &self.filename)
    }

    fn create_id(&self, fn_name: Option<&str>, span: Span, is_workflow: bool) -> String {
        let prefix = if is_workflow { "workflow" } else { "step" };
        match fn_name {
            Some(name) if name.starts_with("__builtin") => name.to_string(),
            Some(name) => naming::format_name(prefix, &self.module_path(), name),
            None => naming::format_name(prefix, &self.module_path(), span.lo.0),
        }
    }

    fn create_object_property_id(
        &self,
        parent_var: &str,
        prop_name: &str,
        workflow_name: Option<&str>,
    ) -> String {
        let fn_name = match workflow_name {
            Some(wf) if !wf.is_empty() => format!("{wf}/{parent_var}/{prop_name}"),
            _ => format!("{parent_var}/{prop_name}"),
        };
        naming::format_name("step", &self.module_path(), &fn_name)
    }

    fn class_id_for(&self, class_name: &str) -> String {
        naming::format_name("class", &self.module_path(), class_name)
    }

    fn workflow_id_for_binding(&self, fn_name: &str, span: Span) -> String {
        let is_auto_default = (fn_name == "__default" || fn_name.starts_with("__default$"))
            && self
                .workflow_export_to_const_name
                .get("default")
                .is_some_and(|c| c == fn_name);
        let id_name = if is_auto_default { "default" } else { fn_name };
        self.create_id(Some(id_name), span, true)
    }

    fn generate_unique_name(&self, base_name: &str) -> String {
        let mut name = base_name.to_string();
        let mut counter = 0;
        while self.declared_identifiers.contains(&name) {
            counter += 1;
            name = format!("{base_name}${counter}");
        }
        name
    }

    fn next_anonymous_step_name(&mut self) -> String {
        let name = format!("_anonymousStep{}", self.anonymous_fn_counter);
        self.anonymous_fn_counter += 1;
        name
    }

    fn insert_step_function_name(&mut self, name: String) {
        if self.in_module_level {
            self.module_level_step_names.insert(name.clone());
        }
        self.step_function_names.insert(name);
    }

    fn is_module_level_step(&self, name: &str) -> bool {
        self.step_function_names.contains(name)
            && (!self.nested_step_local_names.contains(name)
                || self.module_level_step_names.contains(name))
    }

    fn register_module_step(&mut self, name: &str, span: Span) {
        if self.registered_functions.insert(name.to_string()) {
            self.step_functions_needing_id
                .push((name.to_string(), span));
        }
    }

    fn claim_unique_step_name(&mut self, scope: &str, name: &str) -> String {
        let qualify = |c: &str| {
            if scope.is_empty() {
                c.to_string()
            } else {
                format!("{scope}/{c}")
            }
        };
        let explicit = qualify(name);
        self.reserved_step_names.insert(explicit.clone());
        if self.claimed_step_names.insert(explicit) {
            return name.to_string();
        }
        for counter in 1.. {
            let candidate = format!("{name}~{counter}");
            let qualified = qualify(&candidate);
            if !self.claimed_step_names.contains(&qualified)
                && !self.reserved_step_names.contains(&qualified)
            {
                self.claimed_step_names.insert(qualified);
                return candidate;
            }
        }
        unreachable!()
    }

    fn claim_step_name_at(&mut self, scope: &str, name: &str, span: Span) -> String {
        if let Some(full) = self.step_mode_step_names.get(&(span.lo.0, span.hi.0)) {
            let local = if scope.is_empty() {
                Some(full.as_str())
            } else {
                full.strip_prefix(scope)
                    .and_then(|rest| rest.strip_prefix('/'))
            };
            if let Some(local) = local {
                return local.to_string();
            }
        }
        self.claim_unique_step_name(scope, name)
    }

    fn claim_nested_step_name(
        &mut self,
        fn_name: &str,
        parent_name: &str,
        span: Span,
    ) -> (String, String) {
        let local_name = self.claim_step_name_at(parent_name, fn_name, span);
        let full = if parent_name.is_empty() {
            local_name.clone()
        } else {
            format!("{parent_name}/{local_name}")
        };
        self.nested_step_local_names.insert(fn_name.to_string());
        self.nested_step_full_names.insert(full.clone());
        self.step_name_assignments
            .push((span.lo.0, span.hi.0, full.clone()));
        (local_name, full)
    }

    fn claim_object_property_step_name(
        &mut self,
        parent_var: &str,
        prop_key: &str,
        span: Span,
    ) -> String {
        let scope = match &self.current_workflow_function_name {
            Some(wf) => format!("{wf}/{parent_var}"),
            None => parent_var.to_string(),
        };
        let claimed = self.claim_step_name_at(&scope, prop_key, span);
        self.step_name_assignments
            .push((span.lo.0, span.hi.0, format!("{scope}/{claimed}")));
        claimed
    }

    fn claim_hoisted_step_binding(&mut self, base: &str) -> String {
        let base = naming::sanitize_ident_part(&base.replace('~', "$"));
        let mut binding = base.clone();
        let mut counter = 0;
        while self.declared_identifiers.contains(&binding)
            || self.hoisted_step_bindings.contains(&binding)
        {
            counter += 1;
            binding = format!("{base}${counter}");
        }
        self.hoisted_step_bindings.insert(binding.clone());
        binding
    }

    fn object_property_step_binding(
        &mut self,
        workflow_name: &str,
        parent_var: &str,
        prop_key: &str,
    ) -> String {
        let key = (
            workflow_name.to_string(),
            parent_var.to_string(),
            prop_key.to_string(),
        );
        if let Some(binding) = self.object_property_step_bindings.get(&key) {
            return binding.clone();
        }
        let safe_parent = parent_var.replace('/', "$");
        let base = if workflow_name.is_empty() {
            format!("{safe_parent}${prop_key}")
        } else {
            format!("{workflow_name}${safe_parent}${prop_key}")
        };
        let binding = self.claim_hoisted_step_binding(&base);
        self.object_property_step_bindings
            .insert(key, binding.clone());
        binding
    }

    fn run_silent_step_prepass(&self, program: &Program, full_program: bool) -> Self {
        let mut cloned = program.clone();
        let mut prepass = StepTransform::new(
            TransformMode::Step,
            self.filename.clone(),
            self.module_specifier.clone(),
        );
        let silent =
            swc_core::common::errors::Handler::with_emitter_writer(Box::new(std::io::sink()), None);
        HANDLER.set(&silent, || {
            if full_program {
                cloned.visit_mut_with(&mut prepass);
            } else {
                cloned.visit_mut_children_with(&mut prepass);
            }
        });
        prepass
    }

    // -------------------------------------------------------------------------
    // Directive & Serde Detection
    // -------------------------------------------------------------------------

    fn has_step_fn(&self, f: &Function, is_exported: bool) -> bool {
        (self.has_file_step_directive && is_exported)
            || has_directive_in_body(f.body.as_ref(), Directive::Step)
    }

    fn has_workflow_fn(&self, f: &Function, is_exported: bool) -> bool {
        (self.has_file_workflow_directive && is_exported)
            || has_directive_in_body(f.body.as_ref(), Directive::Workflow)
    }

    fn has_step_arrow(&self, a: &ArrowExpr, is_exported: bool) -> bool {
        (self.has_file_step_directive && is_exported)
            || has_directive_in_arrow(&a.body, Directive::Step)
    }

    fn has_workflow_arrow(&self, a: &ArrowExpr, is_exported: bool) -> bool {
        (self.has_file_workflow_directive && is_exported)
            || has_directive_in_arrow(&a.body, Directive::Workflow)
    }

    fn extract_symbol_for_name(expr: &Expr) -> Option<String> {
        let Expr::Call(call) = expr else { return None };
        let Callee::Expr(callee) = &call.callee else {
            return None;
        };
        let Expr::Member(m) = &**callee else {
            return None;
        };
        let (Expr::Ident(obj), MemberProp::Ident(prop)) = (&*m.obj, &m.prop) else {
            return None;
        };
        if obj.sym != "Symbol" || prop.sym != "for" {
            return None;
        }
        let Expr::Lit(Lit::Str(s)) = &*call.args.first()?.expr else {
            return None;
        };
        Some(s.value.to_string_lossy().into_owned())
    }

    fn is_require_call(expr: &Expr) -> bool {
        matches!(
            expr,
            Expr::Call(call)
                if call.args.len() == 1
                    && matches!(&*call.args[0].expr, Expr::Lit(Lit::Str(_)))
                    && matches!(&call.callee, Callee::Expr(c) if matches!(&**c, Expr::Ident(id) if id.sym == "require"))
        )
    }

    fn serde_symbol_for_name(name: &str) -> Option<&'static str> {
        match name {
            "WORKFLOW_SERIALIZE" | "workflow-serialize" => Some("workflow-serialize"),
            "WORKFLOW_DESERIALIZE" | "workflow-deserialize" => Some("workflow-deserialize"),
            _ => None,
        }
    }

    fn is_workflow_serialization_symbol(&self, expr: &Expr, target: &str) -> bool {
        if let Some(name) = Self::extract_symbol_for_name(expr) {
            return name == target;
        }
        if let Expr::Ident(id) = expr {
            return self
                .serialization_symbol_identifiers
                .get(id.sym.as_str())
                .is_some_and(|&s| s == target);
        }
        if let Expr::Member(m) = expr
            && let (Expr::Ident(obj), MemberProp::Ident(prop)) = (&*m.obj, &m.prop)
            && self
                .require_namespace_identifiers
                .contains(obj.sym.as_str())
        {
            return Self::serde_symbol_for_name(prop.sym.as_str()) == Some(target);
        }
        false
    }

    fn has_custom_serialization_methods(&self, class: &Class) -> bool {
        let (mut ser, mut deser) = (false, false);
        for member in &class.body {
            if let ClassMember::Method(m) = member
                && m.is_static
                && let PropName::Computed(c) = &m.key
            {
                ser |= self.is_workflow_serialization_symbol(&c.expr, "workflow-serialize");
                deser |= self.is_workflow_serialization_symbol(&c.expr, "workflow-deserialize");
            }
        }
        ser && deser
    }

    fn track_serialization_bindings(&mut self, declarator: &VarDeclarator) {
        let Some(init) = declarator.init.as_deref() else {
            return;
        };
        if let Pat::Ident(ident) = &declarator.name {
            if let Some(sym) =
                Self::extract_symbol_for_name(init).and_then(|s| Self::serde_symbol_for_name(&s))
            {
                self.serialization_symbol_identifiers
                    .insert(ident.id.sym.to_string(), sym);
            }
            if Self::is_require_call(init) {
                self.require_namespace_identifiers
                    .insert(ident.id.sym.to_string());
            }
        } else if let Pat::Object(obj_pat) = &declarator.name
            && Self::is_require_call(init)
        {
            for prop in &obj_pat.props {
                match prop {
                    ObjectPatProp::Assign(a) => {
                        if let Some(sym) = Self::serde_symbol_for_name(a.key.sym.as_str()) {
                            self.serialization_symbol_identifiers
                                .insert(a.key.sym.to_string(), sym);
                        }
                    }
                    ObjectPatProp::KeyValue(kv) => {
                        if let (Some(key), Pat::Ident(local)) =
                            (Self::prop_name_string(&kv.key), &*kv.value)
                            && let Some(sym) = Self::serde_symbol_for_name(&key)
                        {
                            self.serialization_symbol_identifiers
                                .insert(local.id.sym.to_string(), sym);
                        }
                    }
                    ObjectPatProp::Rest(_) => {}
                }
            }
        }
    }

    fn record_decl_bindings(&mut self, decl: &Decl) {
        match decl {
            Decl::Fn(f) => {
                self.declared_identifiers.insert(f.ident.sym.to_string());
            }
            Decl::Class(c) => {
                self.declared_identifiers.insert(c.ident.sym.to_string());
            }
            Decl::Var(v) => {
                for d in &v.decls {
                    for id in find_pat_ids::<_, Ident>(&d.name) {
                        self.declared_identifiers.insert(id.sym.to_string());
                    }
                    self.track_serialization_bindings(d);
                }
            }
            _ => {}
        }
    }

    fn collect_module_bindings(&mut self, items: &[ModuleItem]) {
        for item in items {
            match item {
                ModuleItem::Stmt(Stmt::Decl(d)) => self.record_decl_bindings(d),
                ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(e)) => {
                    self.record_decl_bindings(&e.decl);
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(d)) => match &d.decl {
                    DefaultDecl::Fn(FnExpr {
                        ident: Some(id), ..
                    })
                    | DefaultDecl::Class(ClassExpr {
                        ident: Some(id), ..
                    }) => {
                        self.declared_identifiers.insert(id.sym.to_string());
                    }
                    _ => {}
                },
                ModuleItem::ModuleDecl(ModuleDecl::Import(import_decl)) => {
                    for spec in &import_decl.specifiers {
                        let local = match spec {
                            ImportSpecifier::Named(named) => {
                                let local_name = named.local.sym.to_string();
                                let imported = named
                                    .imported
                                    .as_ref()
                                    .map(|i| match i {
                                        ModuleExportName::Ident(id) => id.sym.to_string(),
                                        ModuleExportName::Str(s) => {
                                            s.value.to_string_lossy().into_owned()
                                        }
                                    })
                                    .unwrap_or_else(|| local_name.clone());
                                if let Some(sym) = Self::serde_symbol_for_name(&imported) {
                                    self.serialization_symbol_identifiers
                                        .insert(local_name.clone(), sym);
                                }
                                local_name
                            }
                            ImportSpecifier::Default(d) => d.local.sym.to_string(),
                            ImportSpecifier::Namespace(ns) => ns.local.sym.to_string(),
                        };
                        self.declared_identifiers.insert(local.clone());
                        self.module_imports.insert(local);
                    }
                }
                _ => {}
            }
        }
    }

    // -------------------------------------------------------------------------
    // Shared Step & Workflow Helpers
    // -------------------------------------------------------------------------

    fn with_fn_scope(&mut self, has_step: bool, has_wf: bool, f: impl FnOnce(&mut Self)) {
        let saved = (
            self.in_step_function,
            self.in_workflow_function,
            self.current_workflow_function_name.clone(),
            self.in_module_level,
        );
        self.in_step_function |= has_step;
        self.in_workflow_function |= has_wf;
        self.in_module_level = false;
        f(self);
        (
            self.in_step_function,
            self.in_workflow_function,
            self.current_workflow_function_name,
            self.in_module_level,
        ) = saved;
    }

    fn with_workflow_body_scope(&mut self, name: &str, f: impl FnOnce(&mut Self)) {
        let saved = (
            self.in_workflow_function,
            self.current_workflow_function_name
                .replace(name.to_string()),
            self.current_parent_function_name.replace(name.to_string()),
            self.in_module_level,
        );
        self.in_workflow_function = true;
        self.in_module_level = false;
        f(self);
        (
            self.in_workflow_function,
            self.current_workflow_function_name,
            self.current_parent_function_name,
            self.in_module_level,
        ) = saved;
    }

    fn transform_nested_step_fn(
        &mut self,
        name: &str,
        function: &mut Function,
        parent_name: String,
    ) -> Option<Expr> {
        self.insert_step_function_name(name.to_string());
        match self.mode {
            TransformMode::Step => {
                let mut cloned = function.clone();
                remove_directive_in_body(&mut cloned.body, Directive::Step);
                let closure_vars = ClosureVariableCollector::collect_from_function(
                    &cloned,
                    &self.module_imports,
                    &self.declared_identifiers,
                );
                let (local_name, _) =
                    self.claim_nested_step_name(name, &parent_name, function.span);
                self.nested_step_functions.push(HoistedNestedStep {
                    local_name,
                    fn_expr: FnExpr {
                        ident: Some(codegen::ident(name)),
                        function: Box::new(cloned),
                    },
                    span: function.span,
                    closure_vars,
                    was_arrow: false,
                    parent_name,
                    references_lexical_this: false,
                });
                remove_directive_in_body(&mut function.body, Directive::Step);
                None
            }
            TransformMode::Workflow => {
                remove_directive_in_body(&mut function.body, Directive::Step);
                let (_, step_fn_name) =
                    self.claim_nested_step_name(name, &parent_name, function.span);
                let step_id = self.create_id(Some(&step_fn_name), function.span, false);
                let closure_vars = ClosureVariableCollector::collect_from_function(
                    function,
                    &self.module_imports,
                    &self.declared_identifiers,
                );
                Some(codegen::step_proxy_reference(
                    &step_id,
                    &closure_vars,
                    false,
                ))
            }
        }
    }

    fn transform_nested_step_arrow(
        &mut self,
        name: &str,
        arrow: &mut ArrowExpr,
        parent_name: String,
    ) -> Option<Expr> {
        self.insert_step_function_name(name.to_string());
        let references_lexical_this = LexicalThisDetector::detect_in_arrow(arrow);
        match self.mode {
            TransformMode::Step => {
                let mut cloned = arrow.clone();
                remove_directive_in_arrow(&mut cloned.body, Directive::Step);
                let closure_vars = ClosureVariableCollector::collect_from_arrow(
                    &cloned,
                    &self.module_imports,
                    &self.declared_identifiers,
                );
                let (local_name, _) = self.claim_nested_step_name(name, &parent_name, arrow.span);
                self.nested_step_functions.push(HoistedNestedStep {
                    local_name,
                    fn_expr: codegen::arrow_to_fn_expr(Some(name), &cloned),
                    span: arrow.span,
                    closure_vars,
                    was_arrow: true,
                    parent_name,
                    references_lexical_this,
                });
                remove_directive_in_arrow(&mut arrow.body, Directive::Step);
                None
            }
            TransformMode::Workflow => {
                remove_directive_in_arrow(&mut arrow.body, Directive::Step);
                let (_, step_fn_name) = self.claim_nested_step_name(name, &parent_name, arrow.span);
                let step_id = self.create_id(Some(&step_fn_name), arrow.span, false);
                let closure_vars = ClosureVariableCollector::collect_from_arrow(
                    arrow,
                    &self.module_imports,
                    &self.declared_identifiers,
                );
                Some(codegen::step_proxy_reference(
                    &step_id,
                    &closure_vars,
                    references_lexical_this,
                ))
            }
        }
    }

    fn replace_fn_body_with_step_proxy(&self, name: &str, function: &mut Function) {
        remove_directive_in_body(&mut function.body, Directive::Step);
        if let Some(body) = &mut function.body {
            let step_id = self.create_id(Some(name), function.span, false);
            let args = codegen::params_to_args(function.params.iter().map(|p| &p.pat));
            body.stmts = vec![Stmt::Return(ReturnStmt {
                span: DUMMY_SP,
                arg: Some(Box::new(codegen::step_proxy_call(&step_id, args))),
            })];
        }
    }

    fn replace_fn_body_with_workflow_error(
        name: &str,
        start_arg: &str,
        body: &mut Option<FunctionBody>,
    ) {
        remove_directive_in_body(body, Directive::Workflow);
        if let Some(b) = body {
            b.stmts = vec![codegen::workflow_direct_call_error_stmt(name, start_arg)];
        }
    }

    fn replace_arrow_body_with_workflow_error(
        name: &str,
        start_arg: &str,
        body: &mut ArrowFunctionBody,
    ) {
        remove_directive_in_arrow(body, Directive::Workflow);
        *body = ArrowFunctionBody::FunctionBody(FunctionBody {
            span: DUMMY_SP,
            stmts: vec![codegen::workflow_direct_call_error_stmt(name, start_arg)],
        });
    }

    fn scan_object_or_call_steps(&mut self, init: &mut Expr, name: &str) {
        match init {
            Expr::Object(obj) => self.process_object_properties_for_step_functions(obj, name),
            Expr::Call(call) => {
                for arg in &mut call.args {
                    if let Expr::Object(obj) = &mut *arg.expr {
                        self.process_object_properties_for_step_functions(obj, name);
                    }
                }
            }
            _ => {}
        }
    }

    /// Registers a hoisted object-property step and returns its replacement expression.
    fn register_object_prop_step(
        &mut self,
        parent_var: &str,
        prop_key: String,
        fn_expr: FnExpr,
    ) -> Expr {
        let wf_name = self
            .current_workflow_function_name
            .clone()
            .unwrap_or_default();
        self.object_property_step_functions.push(ObjectPropStep {
            parent_var: parent_var.to_string(),
            prop_key: prop_key.clone(),
            fn_expr,
            workflow_name: wf_name.clone(),
        });
        let step_id = self.create_object_property_id(
            parent_var,
            &prop_key,
            self.current_workflow_function_name.as_deref(),
        );
        if !self
            .object_property_workflow_conversions
            .iter()
            .any(|(p, k, id)| p == parent_var && k == &prop_key && id == &step_id)
        {
            self.object_property_workflow_conversions.push((
                parent_var.to_string(),
                prop_key.clone(),
                step_id.clone(),
            ));
        }
        match self.mode {
            TransformMode::Step => {
                let binding = self.object_property_step_binding(&wf_name, parent_var, &prop_key);
                *codegen::ident_expr(&binding)
            }
            TransformMode::Workflow => codegen::step_initializer(&step_id),
        }
    }

    fn process_object_properties_for_step_functions(
        &mut self,
        obj_lit: &mut ObjectLit,
        parent_var: &str,
    ) {
        for prop in &mut obj_lit.props {
            let PropOrSpread::Prop(boxed_prop) = prop else {
                continue;
            };
            match &mut **boxed_prop {
                Prop::KeyValue(kv) => {
                    let Some(raw_key) = Self::prop_name_string(&kv.key) else {
                        continue;
                    };
                    let fn_expr = match &mut *kv.value {
                        Expr::Arrow(a) if has_directive_in_arrow(&a.body, Directive::Step) => {
                            remove_directive_in_arrow(&mut a.body, Directive::Step);
                            Some(codegen::arrow_to_fn_expr(None, a))
                        }
                        Expr::Fn(f)
                            if has_directive_in_body(f.function.body.as_ref(), Directive::Step) =>
                        {
                            remove_directive_in_body(&mut f.function.body, Directive::Step);
                            Some(f.clone())
                        }
                        _ => None,
                    };
                    if let Some(fn_expr) = fn_expr {
                        let prop_key = self.claim_object_property_step_name(
                            parent_var,
                            &raw_key,
                            kv.value.span(),
                        );
                        *kv.value = self.register_object_prop_step(parent_var, prop_key, fn_expr);
                    } else {
                        let compound = format!("{parent_var}/{raw_key}");
                        self.scan_object_or_call_steps(&mut kv.value, &compound);
                    }
                }
                Prop::Method(m) => {
                    let Some(raw_key) = Self::prop_name_string(&m.key) else {
                        continue;
                    };
                    if !has_directive_in_body(m.function.body.as_ref(), Directive::Step) {
                        continue;
                    }
                    let prop_key =
                        self.claim_object_property_step_name(parent_var, &raw_key, m.function.span);
                    remove_directive_in_body(&mut m.function.body, Directive::Step);
                    let replacement = self.register_object_prop_step(
                        parent_var,
                        prop_key,
                        FnExpr {
                            ident: None,
                            function: m.function.clone(),
                        },
                    );
                    **boxed_prop = Prop::KeyValue(KeyValueProp {
                        key: m.key.clone(),
                        value: Box::new(replacement),
                    });
                }
                Prop::Getter(g) => {
                    let Some(raw_key) = Self::prop_name_string(&g.key) else {
                        continue;
                    };
                    if has_directive_in_body(g.function.body.as_ref(), Directive::Workflow) {
                        emit_error(WorkflowErrorKind::UnsupportedWorkflowTarget {
                            span: g.span,
                            kind: "Getters",
                        });
                    } else if has_directive_in_body(g.function.body.as_ref(), Directive::Step) {
                        let prop_key =
                            self.claim_object_property_step_name(parent_var, &raw_key, g.span);
                        let mut body = g.function.body.clone();
                        remove_directive_in_body(&mut body, Directive::Step);
                        let wf_name = self
                            .current_workflow_function_name
                            .clone()
                            .unwrap_or_default();
                        let fn_from_getter = FnExpr {
                            ident: None,
                            function: Box::new(Function {
                                this_param: None,
                                params: vec![],
                                decorators: vec![],
                                span: DUMMY_SP,
                                ctxt: SyntaxContext::empty(),
                                body: body.clone(),
                                is_generator: false,
                                is_async: true,
                                type_params: None,
                                return_type: None,
                            }),
                        };
                        self.object_property_step_functions.push(ObjectPropStep {
                            parent_var: parent_var.to_string(),
                            prop_key: prop_key.clone(),
                            fn_expr: fn_from_getter,
                            workflow_name: wf_name,
                        });
                        let step_id = self.create_object_property_id(
                            parent_var,
                            &prop_key,
                            self.current_workflow_function_name.as_deref(),
                        );
                        match self.mode {
                            TransformMode::Step => g.function.body = body,
                            TransformMode::Workflow => {
                                let parent_part = parent_var.replace('/', "_");
                                let base = match &self.current_workflow_function_name {
                                    Some(wf) => format!("__step_{wf}${parent_part}${prop_key}"),
                                    None => format!("__step_{parent_part}${prop_key}"),
                                };
                                let var_name = self.claim_hoisted_step_binding(&base);
                                self.getter_workflow_proxy_hoists
                                    .push((var_name.clone(), step_id.clone()));
                                g.function.body = Some(FunctionBody {
                                    span: DUMMY_SP,
                                    stmts: vec![Stmt::Return(ReturnStmt {
                                        span: DUMMY_SP,
                                        arg: Some(Box::new(Expr::Call(CallExpr {
                                            span: DUMMY_SP,
                                            ctxt: SyntaxContext::empty(),
                                            callee: Callee::Expr(codegen::ident_expr(&var_name)),
                                            args: vec![],
                                            type_args: None,
                                        }))),
                                    })],
                                });
                            }
                        }
                        self.object_property_workflow_conversions.push((
                            parent_var.to_string(),
                            prop_key,
                            step_id,
                        ));
                    }
                }
                _ => {}
            }
        }
    }

    // -------------------------------------------------------------------------
    // Class Helpers
    // -------------------------------------------------------------------------

    fn prop_name_string(key: &PropName) -> Option<String> {
        match key {
            PropName::Ident(id) => Some(id.sym.to_string()),
            PropName::Str(s) => Some(s.value.to_string_lossy().into_owned()),
            _ => None,
        }
    }

    fn member_prop_name(prop: &MemberProp) -> Option<String> {
        match prop {
            MemberProp::Ident(id) => Some(id.sym.to_string()),
            MemberProp::Computed(c) => match &*c.expr {
                Expr::Lit(Lit::Str(s)) => Some(s.value.to_string_lossy().into_owned()),
                _ => None,
            },
            MemberProp::PrivateName(_) => None,
        }
    }

    fn class_expr_of_initializer(init: &Expr) -> Option<&ClassExpr> {
        match init {
            Expr::Class(c) => Some(c),
            Expr::Paren(p) => Self::class_expr_of_initializer(&p.expr),
            Expr::Assign(a) if a.op == AssignOp::Assign => {
                Self::class_expr_of_initializer(&a.right)
            }
            _ => None,
        }
    }

    fn class_needs_binding_rewrite(&self, class: &Class) -> bool {
        self.has_custom_serialization_methods(class)
            || class.body.iter().any(|m| {
                matches!(
                    m,
                    ClassMember::Method(method)
                        if has_directive_in_body(method.function.body.as_ref(), Directive::Step)
                            || has_directive_in_body(
                                method.function.body.as_ref(),
                                Directive::Workflow,
                            )
                )
            })
    }

    fn resolve_class_expr_name(
        &mut self,
        class_expr: &ClassExpr,
        binding_name: Option<String>,
    ) -> Option<String> {
        binding_name
            .or_else(|| class_expr.ident.as_ref().map(|i| i.sym.to_string()))
            .or_else(|| {
                if !self.class_needs_binding_rewrite(&class_expr.class) {
                    return None;
                }
                self.anonymous_class_counter += 1;
                Some(self.generate_unique_name(&format!(
                    "AnonymousClass{}",
                    self.anonymous_class_counter
                )))
            })
    }

    fn report_nested_class(&mut self, span: Span, feature: &'static str) -> bool {
        if !self.current_class_is_nested {
            return false;
        }
        emit_error(WorkflowErrorKind::NestedClass { span, feature });
        self.current_class_is_nested = false;
        true
    }

    fn class_step_fn_ref(class_ref: &str, kind: ClassStepKind, member: &str) -> Expr {
        let cls = || codegen::ident_expr(class_ref);
        let proto = || codegen::member(cls(), "prototype");
        match kind {
            ClassStepKind::StaticMethod => *codegen::member(cls(), member),
            ClassStepKind::InstanceMethod => *codegen::computed_member(proto(), member),
            ClassStepKind::InstanceGetter => codegen::getter_ref(*proto(), member),
            ClassStepKind::StaticGetter => codegen::getter_ref(*cls(), member),
        }
    }

    fn class_step_workflow_stmts(
        class_ref: &str,
        class_name: &str,
        entry: &ClassStepMember,
    ) -> Vec<Stmt> {
        match entry.kind {
            ClassStepKind::StaticMethod => vec![codegen::class_step_proxy_assignment(
                class_ref,
                &entry.member_name,
                &entry.step_id,
                true,
            )],
            ClassStepKind::InstanceMethod => vec![codegen::class_step_proxy_assignment(
                class_ref,
                &entry.member_name,
                &entry.step_id,
                false,
            )],
            ClassStepKind::InstanceGetter => codegen::class_getter_step_definition(
                class_ref,
                class_name,
                &entry.member_name,
                &entry.step_id,
                false,
            ),
            ClassStepKind::StaticGetter => codegen::class_getter_step_definition(
                class_ref,
                class_name,
                &entry.member_name,
                &entry.step_id,
                true,
            ),
        }
    }

    fn strip_class_step_methods(
        &self,
        class_name: &str,
        body: &mut Vec<ClassMember>,
        allow_str_keys: bool,
    ) {
        let to_strip: Vec<(ClassStepKind, &str)> = self
            .class_step_members
            .iter()
            .filter(|e| e.class_name == class_name)
            .map(|e| (e.kind, e.member_name.as_str()))
            .collect();
        if to_strip.is_empty() {
            return;
        }
        body.retain(|member| {
            let ClassMember::Method(method) = member else {
                return true;
            };
            let name = match &method.key {
                PropName::Ident(id) => Some(id.sym.to_string()),
                PropName::Str(s) if allow_str_keys => Some(s.value.to_string_lossy().into_owned()),
                _ => None,
            };
            let Some(name) = name else { return true };
            let kind = match (matches!(method.kind, MethodKind::Getter), method.is_static) {
                (true, true) => ClassStepKind::StaticGetter,
                (true, false) => ClassStepKind::InstanceGetter,
                (false, true) => ClassStepKind::StaticMethod,
                (false, false) => ClassStepKind::InstanceMethod,
            };
            !to_strip.contains(&(kind, name.as_str()))
        });
        dce::ClassMemberRefCollector::retain_referenced_private_members(body);
    }

    fn build_class_registration_stmts(&mut self, class_name: &str, class_ref: &str) -> Vec<Stmt> {
        let (steps, kept_steps) = std::mem::take(&mut self.class_step_members)
            .into_iter()
            .partition::<Vec<_>, _>(|e| e.class_name == class_name);
        self.class_step_members = kept_steps;

        let (workflows, kept_wfs) = std::mem::take(&mut self.static_method_workflow_registrations)
            .into_iter()
            .partition::<Vec<_>, _>(|e| e.class_name == class_name);
        self.static_method_workflow_registrations = kept_wfs;

        let needs_serde = self.classes_needing_serialization.remove(class_name);
        if needs_serde {
            self.classes_for_manifest.insert(class_name.to_string());
        }

        let mut stmts = Vec::new();
        let ordered_steps: Vec<&ClassStepMember> = CLASS_STEP_ORDER
            .iter()
            .flat_map(|&k| steps.iter().filter(move |e| e.kind == k))
            .collect();

        match self.mode {
            TransformMode::Step if !ordered_steps.is_empty() => {
                stmts.push(codegen::registry_lookup_stmt(
                    "__wf_sym",
                    "__wf_reg",
                    codegen::STEP_REGISTRY_KEY,
                    &["__wf_fn"],
                ));
                for e in ordered_steps {
                    stmts.push(Stmt::Expr(ExprStmt {
                        span: DUMMY_SP,
                        expr: Box::new(Expr::Assign(AssignExpr {
                            span: DUMMY_SP,
                            op: AssignOp::Assign,
                            left: AssignTarget::Simple(SimpleAssignTarget::Ident(BindingIdent {
                                id: codegen::ident("__wf_fn"),
                                type_ann: None,
                            })),
                            right: Box::new(Self::class_step_fn_ref(
                                class_ref,
                                e.kind,
                                &e.member_name,
                            )),
                        })),
                    }));
                    stmts.extend(codegen::step_registration_stmts(
                        "__wf_reg",
                        *codegen::ident_expr("__wf_fn"),
                        codegen::str_lit(&e.step_id),
                        &e.member_name,
                    ));
                }
            }
            TransformMode::Workflow => {
                for e in ordered_steps {
                    stmts.extend(Self::class_step_workflow_stmts(class_ref, class_name, e));
                }
            }
            _ => {}
        }

        if needs_serde {
            stmts.push(codegen::registry_lookup_stmt(
                "__wf_cls_sym",
                "__wf_cls_reg",
                codegen::CLASS_REGISTRY_KEY,
                &[],
            ));
            stmts.extend(codegen::class_registration_stmts(
                "__wf_cls_reg",
                *codegen::ident_expr(class_ref),
                codegen::str_lit(&self.class_id_for(class_name)),
            ));
        }

        for wf in &workflows {
            stmts.extend(codegen::static_workflow_stmts(
                class_ref,
                &wf.member_name,
                &wf.workflow_id,
                self.mode == TransformMode::Workflow,
            ));
        }
        stmts
    }

    fn wrap_class_expr_with_registrations(&mut self, expr: &mut Expr, pending: PendingClassExpr) {
        let stmts =
            self.build_class_registration_stmts(&pending.name, codegen::CLASS_EXPR_IIFE_PARAM);
        if stmts.is_empty() {
            return;
        }
        let Expr::Class(mut class_expr) =
            std::mem::replace(expr, Expr::Invalid(Invalid { span: DUMMY_SP }))
        else {
            unreachable!();
        };
        self.registered_class_expr_spans
            .insert(class_expr.class.span);

        let mut body = Vec::with_capacity(stmts.len() + 2);
        if class_expr.ident.is_none() {
            if let Some(name) = pending.ident_to_insert {
                class_expr.ident = Some(codegen::ident(&name));
            }
            if let Some(name) = pending.name_to_define {
                body.push(codegen::define_name_stmt(
                    *codegen::ident_expr(codegen::CLASS_EXPR_IIFE_PARAM),
                    &name,
                ));
            }
        }
        body.extend(stmts);
        body.push(Stmt::Return(ReturnStmt {
            span: DUMMY_SP,
            arg: Some(codegen::ident_expr(codegen::CLASS_EXPR_IIFE_PARAM)),
        }));

        let iife = Expr::Fn(FnExpr {
            ident: None,
            function: Box::new(Function {
                this_param: None,
                params: vec![Param {
                    span: DUMMY_SP,
                    decorators: vec![],
                    pat: Pat::Ident(BindingIdent {
                        id: codegen::ident(codegen::CLASS_EXPR_IIFE_PARAM),
                        type_ann: None,
                    }),
                }],
                decorators: vec![],
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                body: Some(FunctionBody {
                    span: DUMMY_SP,
                    stmts: body,
                }),
                is_generator: false,
                is_async: false,
                type_params: None,
                return_type: None,
            }),
        });

        *expr = Expr::Call(CallExpr {
            span: class_expr.class.span,
            ctxt: SyntaxContext::empty(),
            callee: Callee::Expr(Box::new(Expr::Paren(ParenExpr {
                span: DUMMY_SP,
                expr: Box::new(iife),
            }))),
            args: vec![ExprOrSpread {
                spread: None,
                expr: Box::new(Expr::Class(class_expr)),
            }],
            type_args: None,
        });
    }

    // -------------------------------------------------------------------------
    // Metadata & Finalization Helpers
    // -------------------------------------------------------------------------

    fn build_metadata_item(&self) -> Option<ModuleItem> {
        let mut steps = BTreeMap::new();
        if !self.step_function_names.is_empty()
            || !self.object_property_workflow_conversions.is_empty()
        {
            for fn_name in self
                .step_function_names
                .iter()
                .filter(|n| self.is_module_level_step(n))
                .chain(self.nested_step_full_names.iter())
            {
                steps.insert(
                    fn_name.clone(),
                    self.create_id(Some(fn_name), DUMMY_SP, false),
                );
            }
            let prefix = format!("step//{}//", self.module_path());
            for (parent_var, prop_name, step_id) in &self.object_property_workflow_conversions {
                let key = step_id
                    .strip_prefix(&prefix)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("{parent_var}/{prop_name}"));
                steps.insert(key, step_id.clone());
            }
        }

        let mut workflows = BTreeMap::new();
        for fn_name in &self.workflow_function_names {
            let actual = self
                .workflow_export_to_const_name
                .get(fn_name.as_str())
                .map(String::as_str)
                .unwrap_or(fn_name.as_str());
            let id_name = if (actual == "__default" || actual.starts_with("__default$"))
                && fn_name == "default"
            {
                "default"
            } else {
                actual
            };
            workflows.insert(
                fn_name.clone(),
                self.create_id(Some(id_name), DUMMY_SP, true),
            );
        }

        let classes: BTreeSet<String> = self.classes_for_manifest.iter().cloned().collect();
        manifest::format_metadata_comment(
            &self.filename,
            &self.module_path(),
            workflows,
            steps,
            classes,
        )
    }

    fn first_non_import_pos(body: &[ModuleItem]) -> usize {
        body.iter()
            .position(|item| !matches!(item, ModuleItem::ModuleDecl(ModuleDecl::Import(_))))
            .unwrap_or(0)
    }

    fn find_default_export_pos(items: &[ModuleItem]) -> Option<usize> {
        items.iter().position(|item| {
            matches!(
                item,
                ModuleItem::ModuleDecl(
                    ModuleDecl::ExportDefaultExpr(_) | ModuleDecl::ExportDefaultDecl(_)
                )
            )
        })
    }

    fn extract_item_fn_bindings(item: &ModuleItem) -> Vec<(String, Span)> {
        let mut out = Vec::new();
        let collect_var = |v: &VarDecl, out: &mut Vec<(String, Span)>| {
            for d in &v.decls {
                if let (Pat::Ident(b), Some(init)) = (&d.name, d.init.as_deref()) {
                    let span = match init {
                        Expr::Fn(f) => f.function.span,
                        Expr::Arrow(a) => a.span,
                        _ => d.span,
                    };
                    out.push((b.id.sym.to_string(), span));
                }
            }
        };
        match item {
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(e)) => match &e.decl {
                Decl::Fn(f) => out.push((f.ident.sym.to_string(), f.function.span)),
                Decl::Var(v) => collect_var(v, &mut out),
                _ => {}
            },
            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(d)) => {
                if let DefaultDecl::Fn(f) = &d.decl
                    && let Some(id) = &f.ident
                {
                    out.push((id.sym.to_string(), f.function.span));
                }
            }
            ModuleItem::Stmt(Stmt::Decl(Decl::Fn(f))) => {
                out.push((f.ident.sym.to_string(), f.function.span));
            }
            ModuleItem::Stmt(Stmt::Decl(Decl::Var(v))) => collect_var(v, &mut out),
            _ => {}
        }
        out
    }

    fn queue_default_workflow_export(&mut self, const_name: String, expr: Expr, span: Span) {
        self.default_workflow_exports
            .push((const_name.clone(), expr, span));
        self.default_exports_to_replace
            .push(("default".to_string(), *codegen::ident_expr(&const_name)));
    }

    fn emit_module_class_registrations(&mut self, body: &mut Vec<ModuleItem>) {
        let members = std::mem::take(&mut self.class_step_members);
        for kind in CLASS_STEP_ORDER {
            for e in members.iter().filter(|e| e.kind == kind) {
                match self.mode {
                    TransformMode::Step => {
                        let fn_ref = Self::class_step_fn_ref(&e.class_name, e.kind, &e.member_name);
                        body.push(ModuleItem::Stmt(codegen::inline_step_registration(
                            &e.step_id,
                            fn_ref,
                            &e.member_name,
                        )));
                    }
                    TransformMode::Workflow => {
                        let stmts =
                            Self::class_step_workflow_stmts(&e.class_name, &e.class_name, e);
                        body.extend(stmts.into_iter().map(ModuleItem::Stmt));
                    }
                }
            }
        }

        let mut sorted_classes: Vec<_> = self.classes_needing_serialization.drain().collect();
        sorted_classes.sort();
        for class_name in sorted_classes {
            let class_id = self.class_id_for(&class_name);
            body.push(ModuleItem::Stmt(codegen::inline_class_registration(
                &class_name,
                &class_id,
            )));
        }

        for wf in std::mem::take(&mut self.static_method_workflow_registrations) {
            let stmts = codegen::static_workflow_stmts(
                &wf.class_name,
                &wf.member_name,
                &wf.workflow_id,
                self.mode == TransformMode::Workflow,
            );
            body.extend(stmts.into_iter().map(ModuleItem::Stmt));
        }
    }

    fn hoist_step_mode_functions(&mut self, body: &mut Vec<ModuleItem>) {
        let mut insert_pos = Self::first_non_import_pos(body);

        for mut nested in std::mem::take(&mut self.nested_step_functions) {
            let step_fn_name = if nested.parent_name.is_empty() {
                nested.local_name.clone()
            } else {
                format!("{}/{}", nested.parent_name, nested.local_name)
            };
            let base = if nested.parent_name.is_empty() {
                nested.local_name
            } else {
                format!("{}${}", nested.parent_name, nested.local_name)
            };
            let hoisted_name = self.claim_hoisted_step_binding(&base);

            if !nested.closure_vars.is_empty()
                && let Some(fn_body) = &mut nested.fn_expr.function.body
            {
                ClosureVariableNormalizer::normalize(&nested.closure_vars, fn_body);
                fn_body
                    .stmts
                    .insert(0, codegen::closure_destructure_stmt(&nested.closure_vars));
            }

            let hoisted_decl = if nested.was_arrow && !nested.references_lexical_this {
                ModuleItem::Stmt(codegen::var_decl_stmt(
                    VarDeclKind::Var,
                    &hoisted_name,
                    Expr::Arrow(codegen::fn_expr_to_arrow(&nested.fn_expr)),
                ))
            } else {
                ModuleItem::Stmt(Stmt::Decl(Decl::Fn(FnDecl {
                    ident: codegen::ident(&hoisted_name),
                    function: nested.fn_expr.function,
                    declare: false,
                })))
            };
            body.insert(insert_pos, hoisted_decl);
            insert_pos += 1;

            let step_id = self.create_id(Some(&step_fn_name), nested.span, false);
            body.insert(
                insert_pos,
                ModuleItem::Stmt(codegen::inline_step_registration(
                    &step_id,
                    *codegen::ident_expr(&hoisted_name),
                    &hoisted_name,
                )),
            );
            insert_pos += 1;
        }

        for step in std::mem::take(&mut self.object_property_step_functions) {
            let hoist_var = self.object_property_step_binding(
                &step.workflow_name,
                &step.parent_var,
                &step.prop_key,
            );
            let step_id = self.create_object_property_id(
                &step.parent_var,
                &step.prop_key,
                (!step.workflow_name.is_empty()).then_some(step.workflow_name.as_str()),
            );
            body.insert(
                insert_pos,
                ModuleItem::Stmt(codegen::var_decl_stmt(
                    VarDeclKind::Var,
                    &hoist_var,
                    Expr::Fn(step.fn_expr),
                )),
            );
            insert_pos += 1;
            body.insert(
                insert_pos,
                ModuleItem::Stmt(codegen::inline_step_registration(
                    &step_id,
                    *codegen::ident_expr(&hoist_var),
                    &hoist_var,
                )),
            );
            insert_pos += 1;
        }
    }

    fn process_stmt(&mut self, stmt: &mut Stmt) {
        match stmt {
            Stmt::Decl(Decl::Fn(fn_decl)) => {
                let fn_name = fn_decl.ident.sym.to_string();
                if self.has_step_fn(&fn_decl.function, false) {
                    if !self.in_module_level {
                        let parent = self
                            .current_parent_function_name
                            .clone()
                            .unwrap_or_default();
                        if let Some(proxy) =
                            self.transform_nested_step_fn(&fn_name, &mut fn_decl.function, parent)
                        {
                            *stmt = codegen::var_decl_stmt(VarDeclKind::Var, &fn_name, proxy);
                        }
                    } else {
                        self.insert_step_function_name(fn_name.clone());
                        match self.mode {
                            TransformMode::Step => {
                                remove_directive_in_body(
                                    &mut fn_decl.function.body,
                                    Directive::Step,
                                );
                                self.register_module_step(&fn_name, fn_decl.function.span);
                                stmt.visit_mut_children_with(self);
                            }
                            TransformMode::Workflow => {
                                self.replace_fn_body_with_step_proxy(
                                    &fn_name,
                                    &mut fn_decl.function,
                                );
                            }
                        }
                    }
                } else if self.has_workflow_fn(&fn_decl.function, false)
                    && fn_decl.function.is_async
                {
                    self.workflow_function_names.insert(fn_name.clone());
                    match self.mode {
                        TransformMode::Step => {
                            stmt.visit_mut_children_with(self);
                            if let Stmt::Decl(Decl::Fn(fn_decl)) = stmt {
                                Self::replace_fn_body_with_workflow_error(
                                    &fn_name,
                                    &fn_name,
                                    &mut fn_decl.function.body,
                                );
                            }
                        }
                        TransformMode::Workflow => {
                            remove_directive_in_body(
                                &mut fn_decl.function.body,
                                Directive::Workflow,
                            );
                            stmt.visit_mut_children_with(self);
                        }
                    }
                } else {
                    stmt.visit_mut_children_with(self);
                }
            }
            Stmt::Decl(Decl::Var(var_decl)) => {
                for decl in &mut var_decl.decls {
                    if let (Pat::Ident(b), Some(Expr::Arrow(arrow))) =
                        (&decl.name, decl.init.as_deref_mut())
                        && let ArrowFunctionBody::Expr(expr) = &mut *arrow.body
                    {
                        let obj = match &mut **expr {
                            Expr::Object(o) => Some(o),
                            Expr::Paren(p) => match &mut *p.expr {
                                Expr::Object(o) => Some(o),
                                _ => None,
                            },
                            _ => None,
                        };
                        if let Some(obj_lit) = obj {
                            let name = b.id.sym.to_string();
                            self.process_object_properties_for_step_functions(obj_lit, &name);
                        }
                    }
                }
                stmt.visit_mut_children_with(self);
            }
            _ => stmt.visit_mut_children_with(self),
        }
    }

    fn convert_module_steps_to_workflow_proxies(&self, items: &mut [ModuleItem]) {
        let convert_fn = |fn_decl: &FnDecl| -> Option<Decl> {
            let fn_name = fn_decl.ident.sym.as_str();
            if !self.is_module_level_step(fn_name) {
                return None;
            }
            let step_id = self.create_id(Some(fn_name), fn_decl.function.span, false);
            let orig_ctxt = fn_decl.ident.ctxt;
            Some(Decl::Var(Box::new(VarDecl {
                span: fn_decl.function.span,
                ctxt: orig_ctxt,
                kind: VarDeclKind::Var,
                declare: false,
                decls: vec![VarDeclarator {
                    span: fn_decl.function.span,
                    name: Pat::Ident(BindingIdent {
                        id: Ident::new(fn_name.into(), fn_decl.ident.span, orig_ctxt),
                        type_ann: None,
                    }),
                    init: Some(Box::new(codegen::step_initializer(&step_id))),
                    definite: false,
                }],
            })))
        };

        let convert_var = |var_decl: &mut VarDecl| {
            for declarator in &mut var_decl.decls {
                if let Pat::Ident(b) = &declarator.name {
                    let name = b.id.sym.as_str();
                    if self.is_module_level_step(name) {
                        let step_id = self.create_id(Some(name), declarator.span, false);
                        declarator.init = Some(Box::new(codegen::step_initializer(&step_id)));
                    }
                }
            }
        };

        for item in items.iter_mut() {
            let decl = match item {
                ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(e)) => &mut e.decl,
                ModuleItem::Stmt(Stmt::Decl(d)) => d,
                _ => continue,
            };
            match decl {
                Decl::Fn(fn_decl) => {
                    if let Some(var_decl) = convert_fn(fn_decl) {
                        *decl = var_decl;
                    }
                }
                Decl::Var(var_decl) => convert_var(var_decl),
                _ => {}
            }
        }
    }

    fn process_exported_var_init(&mut self, name: &str, init: &mut Expr) {
        match init {
            Expr::Fn(fn_expr) => {
                if self.has_step_fn(&fn_expr.function, true) {
                    remove_directive_in_body(&mut fn_expr.function.body, Directive::Step);
                    match self.mode {
                        TransformMode::Step => {
                            self.register_module_step(name, fn_expr.function.span);
                        }
                        TransformMode::Workflow => {
                            let step_id = self.create_id(Some(name), fn_expr.function.span, false);
                            *init = codegen::step_initializer(&step_id);
                        }
                    }
                } else if self.has_workflow_fn(&fn_expr.function, true) && fn_expr.function.is_async
                {
                    match self.mode {
                        TransformMode::Step => Self::replace_fn_body_with_workflow_error(
                            name,
                            name,
                            &mut fn_expr.function.body,
                        ),
                        TransformMode::Workflow => remove_directive_in_body(
                            &mut fn_expr.function.body,
                            Directive::Workflow,
                        ),
                    }
                }
            }
            Expr::Arrow(arrow) => {
                if self.has_step_arrow(arrow, true) {
                    self.insert_step_function_name(name.to_string());
                    remove_directive_in_arrow(&mut arrow.body, Directive::Step);
                    match self.mode {
                        TransformMode::Step => self.register_module_step(name, arrow.span),
                        TransformMode::Workflow => {
                            let step_id = self.create_id(Some(name), arrow.span, false);
                            *init = codegen::step_initializer(&step_id);
                        }
                    }
                } else if self.has_workflow_arrow(arrow, true) {
                    if !arrow.is_async {
                        emit_error(WorkflowErrorKind::NonAsyncFunction {
                            span: arrow.span,
                            directive: "use workflow",
                        });
                    } else {
                        self.workflow_function_names.insert(name.to_string());
                        match self.mode {
                            TransformMode::Step => Self::replace_arrow_body_with_workflow_error(
                                name,
                                name,
                                &mut arrow.body,
                            ),
                            TransformMode::Workflow => {
                                remove_directive_in_arrow(&mut arrow.body, Directive::Workflow);
                            }
                        }
                    }
                }
            }
            _ => self.scan_object_or_call_steps(init, name),
        }
    }

    fn process_var_decl_init(&mut self, name: &str, init: &mut Expr) {
        match init {
            Expr::Fn(fn_expr) => {
                if self.has_step_fn(&fn_expr.function, false) {
                    if !self.in_module_level {
                        let parent = self
                            .current_parent_function_name
                            .clone()
                            .unwrap_or_default();
                        if let Some(proxy) =
                            self.transform_nested_step_fn(name, &mut fn_expr.function, parent)
                        {
                            *init = proxy;
                        }
                        return;
                    }
                    self.insert_step_function_name(name.to_string());
                    match self.mode {
                        TransformMode::Step => {
                            remove_directive_in_body(&mut fn_expr.function.body, Directive::Step);
                            self.register_module_step(name, fn_expr.function.span);
                        }
                        TransformMode::Workflow => {
                            self.replace_fn_body_with_step_proxy(name, &mut fn_expr.function);
                        }
                    }
                } else if self.has_workflow_fn(&fn_expr.function, false) {
                    if !fn_expr.function.is_async {
                        emit_error(WorkflowErrorKind::NonAsyncFunction {
                            span: fn_expr.function.span,
                            directive: "use workflow",
                        });
                    } else {
                        self.workflow_function_names.insert(name.to_string());
                        self.with_workflow_body_scope(name, |this| {
                            if let Some(body) = &mut fn_expr.function.body {
                                body.visit_mut_with(this);
                            }
                        });
                        match self.mode {
                            TransformMode::Step => Self::replace_fn_body_with_workflow_error(
                                name,
                                name,
                                &mut fn_expr.function.body,
                            ),
                            TransformMode::Workflow => remove_directive_in_body(
                                &mut fn_expr.function.body,
                                Directive::Workflow,
                            ),
                        }
                    }
                } else {
                    let old_parent = self.current_parent_function_name.replace(name.to_string());
                    let old_mod = std::mem::replace(&mut self.in_module_level, false);
                    fn_expr.visit_mut_children_with(self);
                    self.current_parent_function_name = old_parent;
                    self.in_module_level = old_mod;
                }
            }
            Expr::Arrow(arrow) => {
                if self.has_step_arrow(arrow, false) {
                    if !self.in_module_level {
                        let parent = self
                            .current_parent_function_name
                            .clone()
                            .unwrap_or_default();
                        if let Some(proxy) = self.transform_nested_step_arrow(name, arrow, parent) {
                            *init = proxy;
                        }
                    } else {
                        self.insert_step_function_name(name.to_string());
                        match self.mode {
                            TransformMode::Step => {
                                remove_directive_in_arrow(&mut arrow.body, Directive::Step);
                                self.register_module_step(name, arrow.span);
                            }
                            TransformMode::Workflow => {
                                remove_directive_in_arrow(&mut arrow.body, Directive::Step);
                                let step_id = self.create_id(Some(name), arrow.span, false);
                                let args = codegen::params_to_args(arrow.params.iter());
                                *arrow.body = ArrowFunctionBody::Expr(Box::new(
                                    codegen::step_proxy_call(&step_id, args),
                                ));
                            }
                        }
                    }
                } else if self.has_workflow_arrow(arrow, false) {
                    if !arrow.is_async {
                        emit_error(WorkflowErrorKind::NonAsyncFunction {
                            span: arrow.span,
                            directive: "use workflow",
                        });
                    } else {
                        self.workflow_function_names.insert(name.to_string());
                        self.with_workflow_body_scope(name, |this| {
                            arrow.body.visit_mut_with(this);
                        });
                        match self.mode {
                            TransformMode::Step => Self::replace_arrow_body_with_workflow_error(
                                name,
                                name,
                                &mut arrow.body,
                            ),
                            TransformMode::Workflow => {
                                remove_directive_in_arrow(&mut arrow.body, Directive::Workflow);
                            }
                        }
                    }
                } else {
                    let old_parent = self.current_parent_function_name.replace(name.to_string());
                    let old_mod = std::mem::replace(&mut self.in_module_level, false);
                    arrow.visit_mut_children_with(self);
                    self.current_parent_function_name = old_parent;
                    self.in_module_level = old_mod;
                }
            }
            _ => self.scan_object_or_call_steps(init, name),
        }
    }

    fn process_default_workflow_fn(&mut self, fn_expr: &mut FnExpr, explicit_name: Option<String>) {
        let is_anonymous = explicit_name.is_none();
        let const_name = explicit_name.unwrap_or_else(|| self.generate_unique_name("__default"));
        self.workflow_export_to_const_name
            .insert("default".to_string(), const_name.clone());
        self.workflow_function_names.insert("default".to_string());
        match self.mode {
            TransformMode::Step => Self::replace_fn_body_with_workflow_error(
                &const_name,
                &const_name,
                &mut fn_expr.function.body,
            ),
            TransformMode::Workflow => {
                remove_directive_in_body(&mut fn_expr.function.body, Directive::Workflow);
            }
        }
        if is_anonymous {
            let span = fn_expr.function.span;
            self.queue_default_workflow_export(const_name, Expr::Fn(fn_expr.clone()), span);
        }
    }
}

impl VisitMut for StepTransform {
    noop_visit_mut_type!();

    fn visit_mut_program(&mut self, program: &mut Program) {
        if self.mode == TransformMode::Step && ExplicitTildeStepDetector::detect(program) {
            self.reserved_step_names = self
                .run_silent_step_prepass(program, false)
                .reserved_step_names;
        }
        if self.mode == TransformMode::Workflow && NestedStepDetector::detect(program) {
            for (lo, hi, name) in self
                .run_silent_step_prepass(program, true)
                .step_name_assignments
            {
                self.claimed_step_names.insert(name.clone());
                self.step_mode_step_names.insert((lo, hi), name);
            }
        }

        program.visit_mut_children_with(self);
        self.classes_for_manifest
            .extend(self.classes_needing_serialization.iter().cloned());

        match program {
            Program::Module(module) => {
                if self.mode == TransformMode::Step {
                    self.hoist_step_mode_functions(&mut module.body);
                } else if !self.getter_workflow_proxy_hoists.is_empty() {
                    let pos = Self::first_non_import_pos(&module.body);
                    for (offset, (var_name, step_id)) in
                        std::mem::take(&mut self.getter_workflow_proxy_hoists)
                            .into_iter()
                            .enumerate()
                    {
                        module.body.insert(
                            pos + offset,
                            ModuleItem::Stmt(codegen::var_decl_stmt(
                                VarDeclKind::Var,
                                &var_name,
                                codegen::step_initializer(&step_id),
                            )),
                        );
                    }
                }

                self.emit_module_class_registrations(&mut module.body);
                dce::remove_dead_code(
                    &mut module.body,
                    &self.step_function_names,
                    &self.workflow_function_names,
                    &self.registered_class_expr_spans,
                    self.mode == TransformMode::Step,
                );

                if let Some(meta_item) = self.build_metadata_item() {
                    let pos = Self::first_non_import_pos(&module.body);
                    module.body.insert(pos, meta_item);
                }
            }
            Program::Script(script)
                if !self.step_function_names.is_empty()
                    || !self.workflow_function_names.is_empty() =>
            {
                let mut items: Vec<ModuleItem> =
                    script.body.iter().cloned().map(ModuleItem::Stmt).collect();
                if self.mode == TransformMode::Step {
                    let mut sorted: Vec<_> = self.classes_needing_serialization.drain().collect();
                    sorted.sort();
                    for cls in sorted {
                        let id = self.class_id_for(&cls);
                        items.push(ModuleItem::Stmt(codegen::inline_class_registration(
                            &cls, &id,
                        )));
                    }
                }
                if let Some(meta_item) = self.build_metadata_item() {
                    items.insert(0, meta_item);
                }
                *program = Program::Module(Module {
                    span: script.span,
                    body: items,
                    shebang: script.shebang.clone(),
                });
            }
            Program::Script(_) => {}
        }
    }

    fn visit_mut_function(&mut self, function: &mut Function) {
        let has_step = has_directive_in_body(function.body.as_ref(), Directive::Step);
        let has_wf = has_directive_in_body(function.body.as_ref(), Directive::Workflow);
        self.with_fn_scope(has_step, has_wf, |this| {
            function.visit_mut_children_with(this)
        });
    }

    fn visit_mut_getter_prop(&mut self, getter: &mut GetterProp) {
        getter.key.visit_mut_with(self);
        getter.function.body.visit_mut_with(self);
    }

    fn visit_mut_setter_prop(&mut self, setter: &mut SetterProp) {
        setter.key.visit_mut_with(self);
        setter.function.params.visit_mut_with(self);
        setter.function.body.visit_mut_with(self);
    }

    fn visit_mut_arrow_expr(&mut self, arrow: &mut ArrowExpr) {
        let has_step = has_directive_in_arrow(&arrow.body, Directive::Step);
        let has_wf = has_directive_in_arrow(&arrow.body, Directive::Workflow);
        self.with_fn_scope(has_step, has_wf, |this| arrow.visit_mut_children_with(this));
    }

    fn visit_mut_super(&mut self, sup: &mut Super) {
        let directive = if self.in_step_function {
            Some("use step")
        } else if self.in_workflow_function {
            Some("use workflow")
        } else {
            None
        };
        if let Some(directive) = directive {
            emit_error(WorkflowErrorKind::ForbiddenExpression {
                span: sup.span,
                expr: "super",
                directive,
            });
        }
    }

    fn visit_mut_module_items(&mut self, items: &mut Vec<ModuleItem>) {
        self.collect_module_bindings(items);
        self.has_file_step_directive = check_module_directive(items, Directive::Step);
        self.has_file_workflow_directive = check_module_directive(items, Directive::Workflow);

        if let Some(ModuleItem::Stmt(Stmt::Expr(ExprStmt { expr, .. }))) = items.first()
            && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr
            && (value == "use workflow"
                || (self.mode == TransformMode::Step && value == "use step"))
        {
            items.remove(0);
        }

        let mut workflow_inserts = Vec::new();
        for (i, item) in items.iter_mut().enumerate() {
            if self.has_file_step_directive {
                validate_file_directive_export(item, Directive::Step);
            }
            if self.has_file_workflow_directive {
                validate_file_directive_export(item, Directive::Workflow);
            }
            item.visit_mut_with(self);

            let is_default_decl = matches!(
                item,
                ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(_))
            );
            for (name, span) in Self::extract_item_fn_bindings(item) {
                let is_wf = if is_default_decl {
                    self.workflow_function_names.contains("default")
                } else {
                    self.workflow_function_names.contains(&name)
                };
                if is_wf {
                    let wf_id = self.workflow_id_for_binding(&name, span);
                    workflow_inserts.push((
                        i + 1,
                        ModuleItem::Stmt(codegen::workflow_id_assignment(&name, &wf_id)),
                    ));
                    if self.mode == TransformMode::Workflow {
                        workflow_inserts.push((
                            i + 1,
                            ModuleItem::Stmt(codegen::workflow_registration(
                                &wf_id,
                                *codegen::ident_expr(&name),
                            )),
                        ));
                    }
                }
            }
        }
        for (idx, item) in workflow_inserts.into_iter().rev() {
            items.insert(idx, item);
        }

        // Default workflow exports -> `const __default = ...; __default.workflowId = ...; export
        // default __default;`
        if !self.default_workflow_exports.is_empty() {
            let default_wfs = std::mem::take(&mut self.default_workflow_exports);
            let default_repls = std::mem::take(&mut self.default_exports_to_replace);
            if let Some(pos) = Self::find_default_export_pos(items) {
                items.remove(pos);
                for (const_name, fn_expr, span) in default_wfs {
                    items.insert(
                        pos,
                        ModuleItem::Stmt(codegen::var_decl_stmt(
                            VarDeclKind::Const,
                            &const_name,
                            fn_expr,
                        )),
                    );
                    let wf_id = self.workflow_id_for_binding(&const_name, span);
                    items.insert(
                        pos + 1,
                        ModuleItem::Stmt(codegen::workflow_id_assignment(&const_name, &wf_id)),
                    );
                    let mut export_pos = pos + 2;
                    if self.mode == TransformMode::Workflow {
                        items.insert(
                            export_pos,
                            ModuleItem::Stmt(codegen::workflow_registration(
                                &wf_id,
                                *codegen::ident_expr(&const_name),
                            )),
                        );
                        export_pos += 1;
                    }
                    for (_, repl_expr) in &default_repls {
                        items.insert(
                            export_pos,
                            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(
                                ExportDefaultExpr {
                                    span: DUMMY_SP,
                                    expr: Box::new(repl_expr.clone()),
                                },
                            )),
                        );
                    }
                }
            }
        } else {
            for (export_name, repl_expr) in std::mem::take(&mut self.default_exports_to_replace) {
                if export_name == "default"
                    && let Some(pos) = Self::find_default_export_pos(items)
                {
                    let span = items[pos].span();
                    items[pos] =
                        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(ExportDefaultExpr {
                            span,
                            expr: Box::new(repl_expr),
                        }));
                }
            }
        }

        if !self.default_class_exports.is_empty()
            && let Some(pos) = Self::find_default_export_pos(items)
        {
            items.remove(pos);
            for (const_name, class_expr) in std::mem::take(&mut self.default_class_exports) {
                items.insert(
                    pos,
                    ModuleItem::Stmt(codegen::var_decl_stmt(
                        VarDeclKind::Const,
                        &const_name,
                        Expr::Class(class_expr),
                    )),
                );
                items.insert(
                    pos + 1,
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(ExportDefaultExpr {
                        span: DUMMY_SP,
                        expr: codegen::ident_expr(&const_name),
                    })),
                );
            }
        }

        if self.mode == TransformMode::Step && !self.step_functions_needing_id.is_empty() {
            let needed = std::mem::take(&mut self.step_functions_needing_id);
            let mut inserts = Vec::new();
            for (i, item) in items.iter().enumerate() {
                for (name, span) in Self::extract_item_fn_bindings(item) {
                    if needed.iter().any(|(n, _)| n == &name) {
                        let step_id = self.create_id(Some(&name), span, false);
                        inserts.push((
                            i + 1,
                            ModuleItem::Stmt(codegen::inline_step_registration(
                                &step_id,
                                *codegen::ident_expr(&name),
                                &name,
                            )),
                        ));
                    }
                }
            }
            inserts.sort_by_key(|a| std::cmp::Reverse(a.0));
            for (pos, item) in inserts {
                items.insert(pos, item);
            }
        }

        if self.mode == TransformMode::Workflow {
            self.convert_module_steps_to_workflow_proxies(items);
        }
    }

    fn visit_mut_fn_decl(&mut self, fn_decl: &mut FnDecl) {
        let fn_name = fn_decl.ident.sym.to_string();
        if self.has_step_fn(&fn_decl.function, false) {
            self.insert_step_function_name(fn_name.clone());
            if self.mode == TransformMode::Step {
                remove_directive_in_body(&mut fn_decl.function.body, Directive::Step);
                self.register_module_step(&fn_name, fn_decl.function.span);
            }
        } else if self.has_workflow_fn(&fn_decl.function, false) {
            if !fn_decl.function.is_async {
                emit_error(WorkflowErrorKind::NonAsyncFunction {
                    span: fn_decl.function.span,
                    directive: "use workflow",
                });
            } else {
                self.workflow_function_names.insert(fn_name.clone());
            }
        }

        let old_parent = self.current_parent_function_name.replace(fn_name.clone());
        let old_wf = self.current_workflow_function_name.clone();
        if self.workflow_function_names.contains(&fn_name) {
            self.current_workflow_function_name = Some(fn_name);
        }
        fn_decl.visit_mut_children_with(self);
        self.current_parent_function_name = old_parent;
        self.current_workflow_function_name = old_wf;
    }

    fn visit_mut_stmt(&mut self, stmt: &mut Stmt) {
        self.process_stmt(stmt);
    }

    fn visit_mut_block_stmt(&mut self, block: &mut BlockStmt) {
        for stmt in &mut block.stmts {
            self.process_stmt(stmt);
        }
    }

    fn visit_mut_export_decl(&mut self, export_decl: &mut ExportDecl) {
        let is_wf_fn = matches!(
            &export_decl.decl,
            Decl::Fn(f) if self.workflow_function_names.contains(f.ident.sym.as_str())
                || self.has_workflow_fn(&f.function, true)
        );
        let old_in_wf = self.in_workflow_function;
        let old_wf_name = self.current_workflow_function_name.clone();
        if is_wf_fn && let Decl::Fn(f) = &export_decl.decl {
            self.in_workflow_function = true;
            self.current_workflow_function_name = Some(f.ident.sym.to_string());
        }

        match &mut export_decl.decl {
            Decl::Fn(fn_decl) => {
                let fn_name = fn_decl.ident.sym.to_string();
                if self.has_step_fn(&fn_decl.function, true) {
                    self.insert_step_function_name(fn_name.clone());
                    remove_directive_in_body(&mut fn_decl.function.body, Directive::Step);
                    if self.mode == TransformMode::Step {
                        self.register_module_step(&fn_name, fn_decl.function.span);
                        export_decl.visit_mut_children_with(self);
                    }
                } else if is_wf_fn {
                    if !fn_decl.function.is_async {
                        emit_error(WorkflowErrorKind::NonAsyncFunction {
                            span: fn_decl.function.span,
                            directive: "use workflow",
                        });
                    } else {
                        self.workflow_function_names.insert(fn_name.clone());
                        if self.mode == TransformMode::Workflow {
                            remove_directive_in_body(
                                &mut fn_decl.function.body,
                                Directive::Workflow,
                            );
                        }
                    }
                    export_decl.visit_mut_children_with(self);
                    if let Decl::Fn(fn_decl) = &mut export_decl.decl {
                        if let Some(body) = &mut fn_decl.function.body {
                            body.stmts.retain(|s| !matches!(s, Stmt::Empty(_)));
                            for s in &mut body.stmts {
                                if let Stmt::Decl(Decl::Var(v)) = s {
                                    v.decls.retain(|d| {
                                        !matches!(d.init.as_deref(), Some(Expr::Invalid(_)))
                                    });
                                }
                            }
                            body.stmts.retain(
                                |s| !matches!(s, Stmt::Decl(Decl::Var(v)) if v.decls.is_empty()),
                            );
                        }
                        if self.mode == TransformMode::Step {
                            Self::replace_fn_body_with_workflow_error(
                                &fn_name,
                                &fn_name,
                                &mut fn_decl.function.body,
                            );
                        }
                    }
                } else {
                    export_decl.visit_mut_children_with(self);
                }
            }
            Decl::Var(var_decl) => {
                for decl in &mut var_decl.decls {
                    if let (Pat::Ident(b), Some(init)) = (&decl.name, decl.init.as_deref_mut()) {
                        let name = b.id.sym.to_string();
                        self.process_exported_var_init(&name, init);
                    }
                }
                export_decl.visit_mut_children_with(self);
            }
            _ => export_decl.visit_mut_children_with(self),
        }

        if is_wf_fn && let Decl::Var(var_decl) = &mut export_decl.decl {
            for d in &mut var_decl.decls {
                match d.init.as_deref_mut() {
                    Some(Expr::Arrow(a)) => {
                        remove_directive_in_arrow(&mut a.body, Directive::Workflow);
                    }
                    Some(Expr::Fn(f)) => {
                        remove_directive_in_body(&mut f.function.body, Directive::Workflow);
                    }
                    _ => {}
                }
            }
        }
        self.in_workflow_function = old_in_wf;
        self.current_workflow_function_name = old_wf_name;
    }

    fn visit_mut_var_decl(&mut self, var_decl: &mut VarDecl) {
        for decl in &mut var_decl.decls {
            if let (Pat::Ident(b), Some(init)) = (&decl.name, decl.init.as_deref_mut()) {
                let name = b.id.sym.to_string();
                self.process_var_decl_init(&name, init);
            }
        }
        for decl in &mut var_decl.decls {
            self.current_class_binding_name = match (&decl.name, decl.init.as_deref()) {
                (Pat::Ident(b), Some(init)) if Self::class_expr_of_initializer(init).is_some() => {
                    Some(b.id.sym.to_string())
                }
                _ => None,
            };
            decl.visit_mut_with(self);
            self.current_class_binding_name = None;
        }
    }

    fn visit_mut_prop_or_spread(&mut self, prop: &mut PropOrSpread) {
        if let PropOrSpread::Prop(boxed) = prop {
            match &mut **boxed {
                Prop::Method(m)
                    if has_directive_in_body(m.function.body.as_ref(), Directive::Workflow)
                        && !m.function.is_async =>
                {
                    emit_error(WorkflowErrorKind::NonAsyncFunction {
                        span: m.function.span,
                        directive: "use workflow",
                    });
                }
                Prop::KeyValue(kv) if Self::class_expr_of_initializer(&kv.value).is_some() => {
                    if let Some(name) = Self::prop_name_string(&kv.key) {
                        self.current_class_binding_name = Some(name);
                        self.current_class_binding_from_key = true;
                        prop.visit_mut_children_with(self);
                        self.current_class_binding_name = None;
                        self.current_class_binding_from_key = false;
                        return;
                    }
                }
                _ => {}
            }
        }
        prop.visit_mut_children_with(self);
    }

    fn visit_mut_class_decl(&mut self, class_decl: &mut ClassDecl) {
        let class_name = class_decl.ident.sym.to_string();
        let old_class_name = self.current_class_name.take();
        let old_is_nested = std::mem::replace(&mut self.current_class_is_nested, false);

        if self.in_module_level {
            self.current_class_name = Some(class_name.clone());
            if self.has_custom_serialization_methods(&class_decl.class) {
                self.classes_needing_serialization
                    .insert(class_name.clone());
            }
        } else {
            self.current_class_is_nested = true;
            if self.has_custom_serialization_methods(&class_decl.class) {
                self.report_nested_class(
                    class_decl.class.span,
                    "custom serialization (WORKFLOW_SERIALIZE/WORKFLOW_DESERIALIZE)",
                );
            }
        }

        class_decl.class.visit_mut_with(self);
        if self.mode == TransformMode::Workflow {
            self.strip_class_step_methods(&class_name, &mut class_decl.class.body, true);
        }

        self.current_class_name = old_class_name;
        self.current_class_is_nested = old_is_nested;
    }

    fn visit_mut_class_expr(&mut self, class_expr: &mut ClassExpr) {
        let binding_name = self.current_class_binding_name.take();
        let binding_from_key = std::mem::replace(&mut self.current_class_binding_from_key, false);
        let old_class_name = self.current_class_name.take();
        let old_is_nested = std::mem::replace(&mut self.current_class_is_nested, false);

        let tracked_name = if self.in_module_level {
            let name = self.resolve_class_expr_name(class_expr, binding_name.clone());
            self.current_class_name = name.clone();
            name
        } else {
            self.current_class_is_nested = true;
            None
        };

        let has_serde = self.has_custom_serialization_methods(&class_expr.class);
        if has_serde {
            match &tracked_name {
                Some(name) => {
                    self.classes_needing_serialization.insert(name.clone());
                }
                None => {
                    self.report_nested_class(
                        class_expr.class.span,
                        "custom serialization (WORKFLOW_SERIALIZE/WORKFLOW_DESERIALIZE)",
                    );
                }
            }
        }

        let (ident_to_insert, name_to_define) =
            match (&binding_name, class_expr.ident.is_none(), binding_from_key) {
                (Some(n), true, false) => (Some(n.clone()), None),
                (Some(n), true, true) => (None, Some(n.clone())),
                _ => (None, None),
            };

        class_expr.class.visit_mut_with(self);
        if let (TransformMode::Workflow, Some(name)) = (self.mode, &tracked_name) {
            self.strip_class_step_methods(name, &mut class_expr.class.body, false);
        }

        self.pending_class_expr_registration = tracked_name.map(|name| PendingClassExpr {
            name,
            ident_to_insert,
            name_to_define,
            has_custom_serialization: has_serde,
        });

        self.current_class_name = old_class_name;
        self.current_class_is_nested = old_is_nested;
    }

    fn visit_mut_class_method(&mut self, method: &mut ClassMethod) {
        let is_getter = matches!(method.kind, MethodKind::Getter);
        let has_step = has_directive_in_body(method.function.body.as_ref(), Directive::Step);
        let has_wf = has_directive_in_body(method.function.body.as_ref(), Directive::Workflow);
        if !has_step && !has_wf {
            method.visit_mut_children_with(self);
            return;
        }

        if has_wf {
            if is_getter || !method.is_static {
                emit_error(WorkflowErrorKind::UnsupportedWorkflowTarget {
                    span: method.span,
                    kind: if is_getter {
                        "Getters"
                    } else {
                        "Instance methods"
                    },
                });
                return;
            }
            if !method.function.is_async {
                emit_error(WorkflowErrorKind::NonAsyncFunction {
                    span: method.function.span,
                    directive: "use workflow",
                });
                return;
            }
        }

        let Some(member_name) = Self::prop_name_string(&method.key) else {
            method.visit_mut_children_with(self);
            return;
        };
        let Some(class_name) = self.current_class_name.clone() else {
            let feature = if is_getter {
                "\"use step\" getters"
            } else if has_wf {
                "\"use workflow\" methods"
            } else {
                "\"use step\" methods"
            };
            self.report_nested_class(method.span, feature);
            method.visit_mut_children_with(self);
            return;
        };

        let sep = if method.is_static { "." } else { "#" };
        let full_name = format!("{class_name}{sep}{member_name}");

        if has_step {
            self.insert_step_function_name(full_name.clone());
            if !is_getter || !method.is_static {
                self.classes_needing_serialization
                    .insert(class_name.clone());
            }
            let step_id = self.create_id(Some(&full_name), method.function.span, false);
            remove_directive_in_body(&mut method.function.body, Directive::Step);
            let kind = match (is_getter, method.is_static) {
                (true, true) => ClassStepKind::StaticGetter,
                (true, false) => ClassStepKind::InstanceGetter,
                (false, true) => ClassStepKind::StaticMethod,
                (false, false) => ClassStepKind::InstanceMethod,
            };
            self.class_step_members.push(ClassStepMember {
                class_name: class_name.clone(),
                member_name: member_name.clone(),
                step_id,
                kind,
            });
            if self.mode == TransformMode::Step {
                if is_getter || !method.is_static {
                    let old = self
                        .current_parent_function_name
                        .replace(format!("{class_name}${member_name}"));
                    method.visit_mut_children_with(self);
                    self.current_parent_function_name = old;
                } else {
                    method.visit_mut_children_with(self);
                }
            }
        } else {
            self.workflow_function_names.insert(full_name.clone());
            let workflow_id = self.create_id(Some(&full_name), method.function.span, true);
            self.static_method_workflow_registrations
                .push(ClassWorkflowMember {
                    class_name,
                    member_name,
                    workflow_id,
                });
            match self.mode {
                TransformMode::Workflow => {
                    remove_directive_in_body(&mut method.function.body, Directive::Workflow);
                    method.visit_mut_children_with(self);
                }
                TransformMode::Step => Self::replace_fn_body_with_workflow_error(
                    &full_name,
                    "workflow",
                    &mut method.function.body,
                ),
            }
        }
    }

    fn visit_mut_assign_expr(&mut self, assign: &mut AssignExpr) {
        let had_pending = self.current_class_binding_name.is_some();
        if !had_pending
            && assign.op == AssignOp::Assign
            && Self::class_expr_of_initializer(&assign.right).is_some()
        {
            match &assign.left {
                AssignTarget::Simple(SimpleAssignTarget::Ident(b)) => {
                    self.current_class_binding_name = Some(b.id.sym.to_string());
                }
                AssignTarget::Simple(SimpleAssignTarget::Member(m)) => {
                    if let Some(name) = Self::member_prop_name(&m.prop) {
                        self.current_class_binding_name = Some(name);
                        self.current_class_binding_from_key = true;
                    }
                }
                _ => {}
            }
        }
        assign.visit_mut_children_with(self);
        if !had_pending {
            self.current_class_binding_name = None;
            self.current_class_binding_from_key = false;
        }
    }

    fn visit_mut_expr(&mut self, expr: &mut Expr) {
        match expr {
            Expr::Class(_) => {
                self.pending_class_expr_registration = None;
                expr.visit_mut_children_with(self);
                if let Some(pending) = self.pending_class_expr_registration.take() {
                    self.wrap_class_expr_with_registrations(expr, pending);
                }
                return;
            }
            Expr::Fn(fn_expr)
                if !self.in_module_level && self.has_step_fn(&fn_expr.function, false) =>
            {
                let name = fn_expr
                    .ident
                    .as_ref()
                    .map(|i| i.sym.to_string())
                    .unwrap_or_else(|| self.next_anonymous_step_name());
                let parent = self
                    .current_parent_function_name
                    .clone()
                    .unwrap_or_default();
                if let Some(proxy) =
                    self.transform_nested_step_fn(&name, &mut fn_expr.function, parent)
                {
                    *expr = proxy;
                }
                return;
            }
            Expr::Arrow(arrow) if !self.in_module_level && self.has_step_arrow(arrow, false) => {
                let name = self.next_anonymous_step_name();
                let parent = self
                    .current_parent_function_name
                    .clone()
                    .unwrap_or_default();
                if let Some(proxy) = self.transform_nested_step_arrow(&name, arrow, parent) {
                    *expr = proxy;
                }
                return;
            }
            _ => {}
        }
        expr.visit_mut_children_with(self);
    }

    fn visit_mut_export_default_decl(&mut self, decl: &mut ExportDefaultDecl) {
        match &mut decl.decl {
            DefaultDecl::Fn(fn_expr) => {
                let explicit_name = fn_expr.ident.as_ref().map(|i| i.sym.to_string());
                if self.has_workflow_fn(&fn_expr.function, true) && fn_expr.function.is_async {
                    self.process_default_workflow_fn(fn_expr, explicit_name);
                } else if self.has_step_fn(&fn_expr.function, true) {
                    let fn_name = explicit_name.unwrap_or_else(|| "default".to_string());
                    self.insert_step_function_name(fn_name.clone());
                    match self.mode {
                        TransformMode::Step => {
                            remove_directive_in_body(&mut fn_expr.function.body, Directive::Step);
                            self.register_module_step(&fn_name, fn_expr.function.span);
                        }
                        TransformMode::Workflow => {
                            self.replace_fn_body_with_step_proxy(&fn_name, &mut fn_expr.function);
                        }
                    }
                }
                decl.visit_mut_children_with(self);
            }
            DefaultDecl::Class(class_expr) => {
                let needs_rewrite = class_expr.ident.is_none()
                    && self.class_needs_binding_rewrite(&class_expr.class);
                let saved_const = if needs_rewrite {
                    let name = self.generate_unique_name("__DefaultClass");
                    self.current_class_binding_name = Some(name.clone());
                    Some(name)
                } else {
                    if let Some(id) = &class_expr.ident {
                        self.current_class_binding_name = Some(id.sym.to_string());
                    }
                    None
                };
                decl.visit_mut_children_with(self);
                if let Some(pending) = self.pending_class_expr_registration.take()
                    && let (DefaultDecl::Class(ce), Some(name)) =
                        (&mut decl.decl, pending.ident_to_insert)
                    && ce.ident.is_none()
                    && pending.has_custom_serialization
                {
                    ce.ident = Some(codegen::ident(&name));
                }
                if let Some(const_name) = saved_const
                    && let DefaultDecl::Class(ce) = &decl.decl
                {
                    self.default_class_exports.push((const_name, ce.clone()));
                }
            }
            _ => decl.visit_mut_children_with(self),
        }
    }

    fn visit_mut_export_default_expr(&mut self, expr: &mut ExportDefaultExpr) {
        match &mut *expr.expr {
            Expr::Fn(fn_expr) => {
                if self.has_workflow_fn(&fn_expr.function, true) && fn_expr.function.is_async {
                    self.process_default_workflow_fn(fn_expr, None);
                } else if self.has_step_fn(&fn_expr.function, true) {
                    self.insert_step_function_name("default".to_string());
                }
            }
            Expr::Arrow(arrow) => {
                if self.has_workflow_arrow(arrow, true) {
                    if !arrow.is_async {
                        emit_error(WorkflowErrorKind::NonAsyncFunction {
                            span: arrow.span,
                            directive: "use workflow",
                        });
                    } else {
                        let unique_name = self.generate_unique_name("__default");
                        self.workflow_export_to_const_name
                            .insert("default".to_string(), unique_name.clone());
                        self.workflow_function_names.insert("default".to_string());
                        match self.mode {
                            TransformMode::Step => Self::replace_arrow_body_with_workflow_error(
                                &unique_name,
                                &unique_name,
                                &mut arrow.body,
                            ),
                            TransformMode::Workflow => {
                                remove_directive_in_arrow(&mut arrow.body, Directive::Workflow);
                            }
                        }
                        let span = arrow.span;
                        self.queue_default_workflow_export(
                            unique_name,
                            Expr::Arrow(arrow.clone()),
                            span,
                        );
                    }
                } else if self.has_step_arrow(arrow, true) {
                    self.insert_step_function_name("default".to_string());
                }
            }
            _ => {}
        }
        expr.visit_mut_children_with(self);
    }

    fn visit_mut_object_lit(&mut self, obj_lit: &mut ObjectLit) {
        if self.in_workflow_function {
            let parent_wf = self
                .current_workflow_function_name
                .clone()
                .unwrap_or_default();
            for prop in &mut obj_lit.props {
                let PropOrSpread::Prop(boxed) = prop else {
                    continue;
                };
                match &mut **boxed {
                    Prop::KeyValue(kv) if Self::prop_name_string(&kv.key).is_some() => {
                        match &mut *kv.value {
                            Expr::Arrow(a) if self.has_step_arrow(a, false) => {
                                let name = self.next_anonymous_step_name();
                                if let Some(proxy) =
                                    self.transform_nested_step_arrow(&name, a, parent_wf.clone())
                                {
                                    *kv.value = proxy;
                                }
                            }
                            Expr::Fn(f) if self.has_step_fn(&f.function, false) => {
                                let name = self.next_anonymous_step_name();
                                if let Some(proxy) = self.transform_nested_step_fn(
                                    &name,
                                    &mut f.function,
                                    parent_wf.clone(),
                                ) {
                                    *kv.value = proxy;
                                }
                            }
                            _ => {}
                        }
                    }
                    Prop::Method(m)
                        if Self::prop_name_string(&m.key).is_some()
                            && self.has_step_fn(&m.function, false) =>
                    {
                        let name = self.next_anonymous_step_name();
                        if let Some(proxy) =
                            self.transform_nested_step_fn(&name, &mut m.function, parent_wf.clone())
                        {
                            **boxed = Prop::KeyValue(KeyValueProp {
                                key: m.key.clone(),
                                value: Box::new(proxy),
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
        obj_lit.visit_mut_children_with(self);
    }
}
