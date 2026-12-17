mod naming;

use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use swc_core::{
    common::{DUMMY_SP, SyntaxContext, errors::HANDLER},
    ecma::{
        ast::*,
        visit::{Visit, VisitMut, VisitMutWith, VisitWith, noop_visit_mut_type, noop_visit_type},
    },
};

mod compat;
use compat::{
    ArrowBody, FnBody, Stmts, fn_body, getter_body, getter_body_mut, setter_body, setter_param,
    visit_getter_children, visit_mut_getter_children, visit_mut_setter_children,
    visit_setter_children,
};

/// `ArrowBody`'s block variant, usable as a pattern or an expression.
macro_rules! arrow_block {
    ($($t:tt)*) => { ArrowFunctionBody::FunctionBody($($t)*) };
}

#[derive(Debug, Clone)]
enum WorkflowErrorKind {
    NonAsyncFunction {
        span: swc_core::common::Span,
        directive: &'static str,
    },
    MisplacedDirective {
        span: swc_core::common::Span,
        directive: String,
        location: DirectiveLocation,
    },
    MisspelledDirective {
        span: swc_core::common::Span,
        directive: String,
        expected: &'static str,
    },
    ForbiddenExpression {
        span: swc_core::common::Span,
        expr: &'static str,
        directive: &'static str,
    },
    InvalidExport {
        span: swc_core::common::Span,
        directive: &'static str,
    },
    /// A class declared inside a function that uses step methods or custom
    /// serialization. Its registration would only run when (and each time)
    /// the enclosing function runs, not at module load, so its steps could
    /// not be resolved by ID.
    NestedClass {
        span: swc_core::common::Span,
        feature: &'static str,
    },
}

#[derive(Debug, Clone)]
enum DirectiveLocation {
    Module,
    FunctionBody,
}

/// A module-level class expression that has been visited and may need to be
/// wrapped in a registration IIFE (see `wrap_class_expr_with_registrations`).
#[derive(Debug, Clone)]
struct PendingClassExpr {
    /// Logical class name used for step/class IDs.
    name: String,
    /// When the class expression is anonymous and its name came from the
    /// variable it is assigned to, the name is inserted as the class's own
    /// identifier so that `.name` inference survives the IIFE wrapping.
    /// `None` when the class already has an identifier, or when the name was
    /// derived from a property key and must not be introduced as a binding.
    ident_to_insert: Option<String>,
    /// When the class expression is anonymous and its name came from a
    /// property key (`exports.Foo = class {}`, `{ Foo: class {} }`), `.name`
    /// is set at runtime inside the registration IIFE instead, preserving the
    /// name the original position inferred without introducing a binding.
    /// `None` for generated names, which leave `.name` as it was (`""`).
    name_to_define: Option<String>,
    /// Whether the class defines `WORKFLOW_SERIALIZE`/`WORKFLOW_DESERIALIZE`.
    has_custom_serialization: bool,
}

/// Sanitize a string for use as part of a JavaScript identifier.
/// Replaces characters that are not valid in JS identifiers with `_`.
fn sanitize_ident_part(name: &str) -> String {
    name.chars()
        .map(|ch| match ch {
            'a'..='z' | 'A'..='Z' | '0'..='9' | '_' | '$' => ch,
            _ => '_',
        })
        .collect()
}

fn block_has_use_step_directive(body: Option<&FnBody>) -> bool {
    body.is_some_and(|body| {
        body.stmts.iter().any(|stmt| {
            matches!(
                stmt,
                Stmt::Expr(ExprStmt { expr, .. })
                    if matches!(&**expr, Expr::Lit(Lit::Str(value)) if value.value == "use step")
            )
        })
    })
}

/// Cheaply determine whether step mode can discover a step that workflow mode
/// cannot see after replacing an enclosing function body. Most modules only
/// contain module-level steps, so they do not need the authoritative step-mode
/// naming pre-pass.
struct NestedStepDetector {
    function_depth: usize,
    found: bool,
}

impl NestedStepDetector {
    fn detect(program: &Program) -> bool {
        let mut detector = Self {
            function_depth: 0,
            found: false,
        };
        program.visit_with(&mut detector);
        detector.found
    }

    fn inspect_body(&mut self, body: Option<&FnBody>) {
        if self.function_depth > 0 && block_has_use_step_directive(body) {
            self.found = true;
        }
    }
}

impl Visit for NestedStepDetector {
    noop_visit_type!();

    fn visit_function(&mut self, function: &Function) {
        if self.found {
            return;
        }
        self.inspect_body(function.body.as_ref());
        self.function_depth += 1;
        function.visit_children_with(self);
        self.function_depth -= 1;
    }

    fn visit_arrow_expr(&mut self, arrow: &ArrowExpr) {
        if self.found {
            return;
        }
        if let arrow_block!(body) = &*arrow.body {
            self.inspect_body(Some(body));
        }
        self.function_depth += 1;
        arrow.visit_children_with(self);
        self.function_depth -= 1;
    }

    fn visit_getter_prop(&mut self, getter: &GetterProp) {
        if self.found {
            return;
        }
        self.inspect_body(getter_body(getter).as_ref());
        self.function_depth += 1;
        visit_getter_children(getter, self);
        self.function_depth -= 1;
    }

    fn visit_setter_prop(&mut self, setter: &SetterProp) {
        visit_setter_children(setter, self);
    }
}

fn prop_name_contains_tilde(name: &PropName) -> bool {
    match name {
        PropName::Ident(ident) => ident.sym.contains('~'),
        PropName::Str(value) => value.value.to_string_lossy().contains('~'),
        _ => false,
    }
}

/// Explicit names can only collide with a generated suffix when they contain
/// `~`. Avoid the reservation pass for the common case where no step key can
/// collide with one.
struct ExplicitTildeStepDetector {
    found: bool,
}

impl ExplicitTildeStepDetector {
    fn detect(program: &Program) -> bool {
        let mut detector = Self { found: false };
        program.visit_with(&mut detector);
        detector.found
    }
}

impl Visit for ExplicitTildeStepDetector {
    noop_visit_type!();

    fn visit_key_value_prop(&mut self, prop: &KeyValueProp) {
        if self.found {
            return;
        }
        let has_step = match &*prop.value {
            Expr::Arrow(arrow) => match &*arrow.body {
                arrow_block!(body) => block_has_use_step_directive(Some(body)),
                ArrowBody::Expr(_) => false,
            },
            Expr::Fn(function) => block_has_use_step_directive(function.function.body.as_ref()),
            _ => false,
        };
        if prop_name_contains_tilde(&prop.key) && has_step {
            self.found = true;
        } else {
            prop.visit_children_with(self);
        }
    }

    fn visit_method_prop(&mut self, prop: &MethodProp) {
        if prop_name_contains_tilde(&prop.key)
            && block_has_use_step_directive(prop.function.body.as_ref())
        {
            self.found = true;
        } else if !self.found {
            prop.visit_children_with(self);
        }
    }

    fn visit_getter_prop(&mut self, prop: &GetterProp) {
        if prop_name_contains_tilde(&prop.key)
            && block_has_use_step_directive(getter_body(prop).as_ref())
        {
            self.found = true;
        } else if !self.found {
            visit_getter_children(prop, self);
        }
    }
}

fn emit_error(error: WorkflowErrorKind) {
    let (span, msg) = match error {
        WorkflowErrorKind::NonAsyncFunction { span, directive } => (
            span,
            format!(
                "Functions marked with \"{}\" must be async functions",
                directive
            ),
        ),
        WorkflowErrorKind::MisplacedDirective {
            span,
            directive,
            location,
        } => (
            span,
            format!(
                "The \"{}\" directive must be at the top of the {}",
                directive,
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
            format!(
                "Did you mean \"{}\"? \"{}\" is not a supported directive",
                expected, directive
            ),
        ),
        WorkflowErrorKind::ForbiddenExpression {
            span,
            expr,
            directive,
        } => (
            span,
            format!(
                "Functions marked with \"{}\" cannot use `{}`",
                directive, expr
            ),
        ),
        WorkflowErrorKind::InvalidExport { span, directive } => (
            span,
            if directive == "use step" {
                format!(
                    "Only functions can be exported from a \"{}\" file",
                    directive
                )
            } else {
                format!(
                    "Only async functions can be exported from a \"{}\" file",
                    directive
                )
            },
        ),
        WorkflowErrorKind::NestedClass { span, feature } => (
            span,
            format!(
                "Classes using {} must be declared at the top level of the module, not inside a \
                 function. Registration runs at module load and cannot reach a class declared in \
                 an inner scope",
                feature
            ),
        ),
    };

    HANDLER.with(|handler| handler.struct_span_err(span, &msg).emit());
}

// Helper function to detect similar strings (typos)
fn detect_similar_strings(a: &str, b: &str) -> bool {
    let a_chars: Vec<char> = a.chars().collect();
    let b_chars: Vec<char> = b.chars().collect();

    if (a_chars.len() as i32 - b_chars.len() as i32).abs() > 1 {
        return false;
    }

    let mut differences = 0;
    let mut i = 0;
    let mut j = 0;

    while i < a_chars.len() && j < b_chars.len() {
        if a_chars[i] != b_chars[j] {
            differences += 1;
            if differences > 1 {
                return false;
            }

            if a_chars.len() > b_chars.len() {
                i += 1;
            } else if b_chars.len() > a_chars.len() {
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

    differences + (a_chars.len() - i) + (b_chars.len() - j) == 1
}

/// Check if an object literal has the expected keys for the `using` transformation env object.
/// The env object should have: { stack: [], error: void 0, hasError: false }
fn is_using_env_object(obj: &ObjectLit) -> bool {
    // We expect exactly 3 properties: stack, error, hasError
    if obj.props.len() != 3 {
        return false;
    }

    let mut has_stack = false;
    let mut has_error = false;
    let mut has_has_error = false;

    for prop in &obj.props {
        if let PropOrSpread::Prop(prop) = prop
            && let Prop::KeyValue(kv) = &**prop
                && let PropName::Ident(ident) = &kv.key {
                    match ident.sym.as_ref() {
                        "stack" => has_stack = true,
                        "error" => has_error = true,
                        "hasError" => has_has_error = true,
                        _ => {}
                    }
                }
    }

    has_stack && has_error && has_has_error
}

/// Check if a list of statements represents the TypeScript `using` transformation pattern.
/// When TypeScript transforms `using` declarations, it creates:
/// ```js
/// const env = { stack: [], error: void 0, hasError: false };
/// try { ... } catch (e) { ... } finally { ... }
/// ```
/// This function returns the try block's body if the pattern matches.
///
/// The pattern matching is strict to avoid false positives:
/// - First statement must be a const declaration with an object containing stack/error/hasError
///   keys
/// - Second statement must be a try-catch-finally (all three parts required)
fn get_try_block_from_using_pattern(stmts: &[Stmt]) -> Option<&BlockStmt> {
    // Need at least 2 statements: env declaration and try statement
    if stmts.len() < 2 {
        return None;
    }

    // First statement should be a variable declaration (const env = { stack, error, hasError })
    let first_is_env_decl = match &stmts[0] {
        Stmt::Decl(Decl::Var(var_decl)) => {
            // Check if it's a single declarator with the expected env object
            var_decl.decls.len() == 1 && {
                if let Some(init) = &var_decl.decls[0].init {
                    if let Expr::Object(obj) = &**init {
                        is_using_env_object(obj)
                    } else {
                        false
                    }
                } else {
                    false
                }
            }
        }
        _ => false,
    };

    if !first_is_env_decl {
        return None;
    }

    // Second statement should be a try statement with BOTH catch and finally clauses
    match &stmts[1] {
        Stmt::Try(try_stmt) => {
            // Must have both catch and finally blocks (characteristic of `using` pattern)
            if try_stmt.handler.is_some() && try_stmt.finalizer.is_some() {
                Some(&try_stmt.block)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Check if statements match the `using` pattern (for use in mutable contexts).
/// This is the same logic as get_try_block_from_using_pattern but returns a bool.
fn is_using_pattern(stmts: &[Stmt]) -> bool {
    get_try_block_from_using_pattern(stmts).is_some()
}

/// Helper to get a directive from the first statement of a block.
fn get_directive_from_block(block: &BlockStmt, directive: &str) -> bool {
    if let Some(first_stmt) = block.stmts.first()
        && let Stmt::Expr(ExprStmt { expr, .. }) = first_stmt
            && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr {
                return value == directive;
            }
    false
}

/// Helper to get the first string literal from a block (for misspelling detection).
fn get_first_string_literal_from_block(
    block: &BlockStmt,
) -> Option<(&Str, swc_core::common::Span)> {
    if let Some(first_stmt) = block.stmts.first()
        && let Stmt::Expr(ExprStmt { expr, span, .. }) = first_stmt
            && let Expr::Lit(Lit::Str(s)) = &**expr {
                return Some((s, *span));
            }
    None
}

/// Helper to remove a directive from the first statement of a try block in a `using` pattern.
/// Only removes if the pattern is verified first.
fn remove_directive_from_using_pattern(stmts: &mut [Stmt], directive: &str) {
    // First verify this is actually the using pattern
    if !is_using_pattern(stmts) {
        return;
    }

    if stmts.len() >= 2
        && let Stmt::Try(try_stmt) = &mut stmts[1] {
            let block = &mut try_stmt.block;
            if !block.stmts.is_empty()
                && let Stmt::Expr(ExprStmt { expr, .. }) = &block.stmts[0]
                    && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr
                        && value == directive {
                            block.stmts.remove(0);
                        }
        }
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum TransformMode {
    Step,
    Workflow,
    /// Detection-only mode: walks the AST to find directives and serde
    /// patterns, populates the manifest, but does **not** transform any code.
    /// Used by the discover-entries plugin to validate regexp pre-scan results.
    Detect,
}

#[derive(Debug)]
pub struct StepTransform {
    mode: TransformMode,
    filename: String,
    // The module specifier used for ID generation (e.g., "point@0.0.1" or "./src/models/Point")
    // If None, falls back to using "./{filename}" format
    module_specifier: Option<String>,
    // Track if the file has a top-level "use step" directive
    has_file_step_directive: bool,
    // Track if the file has a top-level "use workflow" directive
    has_file_workflow_directive: bool,
    // Set of function names that are step functions
    step_function_names: HashSet<String>,
    // Set of function names that are workflow functions
    workflow_function_names: HashSet<String>,
    // Map from export name to actual const name for default exports (e.g., "default" ->
    // "__default")
    workflow_export_to_const_name: std::collections::HashMap<String, String>,
    // Set of function names that have been registered (to avoid duplicates)
    registered_functions: HashSet<String>,
    // Track closure variables
    names: Vec<Name>,
    should_track_names: bool,
    in_module_level: bool,
    in_callee: bool,
    // Track context for validation
    in_step_function: bool,
    in_workflow_function: bool,
    // Track the current workflow function name (for nested step naming)
    current_workflow_function_name: Option<String>,
    // Track the current parent function name (for all functions, not just workflows)
    current_parent_function_name: Option<String>,
    // Track workflow functions that need to be expanded into multiple exports
    workflow_exports_to_expand: Vec<(String, Expr, swc_core::common::Span)>,
    // Track workflow functions that need workflowId property assignment
    workflow_functions_needing_id: Vec<(String, swc_core::common::Span)>,
    // Track step functions that need inline IIFE registration
    step_functions_needing_id: Vec<(String, swc_core::common::Span)>,
    // Track step function exports that need to be converted to const declarations in workflow mode
    step_exports_to_convert: Vec<(String, String, swc_core::common::Span)>, /* (fn_name, step_id, span) */
    // Track default exports that need to be replaced with expressions
    default_exports_to_replace: Vec<(String, Expr)>, // (export_name, replacement_expr)
    // Track default workflow exports that need const declarations in workflow mode
    default_workflow_exports: Vec<(String, Expr, swc_core::common::Span)>, /* (const_name, expr,
                                                                            * span) */
    // Track default class exports that need const declarations so the class has an
    // accessible binding name at module scope for registration code (serde / step IIFEs).
    default_class_exports: Vec<(String, ClassExpr)>, // (const_name, class_expr)
    // Track all declared identifiers in module scope to avoid collisions
    declared_identifiers: HashSet<String>,
    // Track object property step functions for hoisting in step mode
    // (parent_var_name, prop_name, fn_expr, span, parent_workflow_name, was_arrow)
    object_property_step_functions:
        Vec<(String, String, FnExpr, swc_core::common::Span, String, bool)>,
    // Track nested step functions inside workflow functions for hoisting in step mode
    // (fn_name, fn_expr, span, closure_vars, was_arrow, parent_workflow_name,
    // references_lexical_this)
    //
    // `references_lexical_this` is set when the original step function was an
    // arrow whose body references the enclosing `this`. In step mode such a
    // step is hoisted as a regular `function` (not an arrow) so the runtime
    // can rebind `this` via `stepFn.apply(thisVal, args)`. In workflow mode
    // the proxy reference is wrapped with `.bind(this)` so the step proxy
    // captures the caller's `this` and forwards it as `thisVal`.
    #[allow(clippy::type_complexity)]
    nested_step_functions: Vec<(
        String,
        FnExpr,
        swc_core::common::Span,
        Vec<String>,
        bool,
        String,
        bool,
    )>,
    // Counter for anonymous function names
    #[allow(dead_code)]
    anonymous_fn_counter: usize,
    // Track object properties that need to be converted to initializer calls in workflow mode
    // (parent_var_name, prop_name, step_id)
    object_property_workflow_conversions: Vec<(String, String, String)>,
    // Local names of steps hoisted out of an enclosing function (e.g.
    // "_anonymousStep0"). Their manifest entries are keyed by the namespaced
    // name in `nested_step_full_names` instead of the bare local name.
    nested_step_local_names: HashSet<String>,
    // Namespaced names (e.g. "myWorkflow/_anonymousStep0") of steps hoisted
    // out of an enclosing function. Each is emitted as its own
    // `__internal_workflows` manifest entry with the same step ID that is
    // registered in step mode and looked up by the `WORKFLOW_USE_STEP` proxy
    // in workflow mode. Keying by the namespaced name keeps same-named nested
    // steps of different workflows from overwriting each other's entries.
    nested_step_full_names: HashSet<String>,
    // Namespaced names already claimed by steps hoisted out of an enclosing
    // function (e.g. "myWorkflow/act", "myWorkflow/helpers/act"). Two steps
    // with the same local name in different block scopes are distinct
    // functions, so the second one is given a `~N` suffix to keep its step ID
    // from colliding with (and silently replacing) the first.
    claimed_step_names: HashSet<String>,
    // Explicit source-level names in each namespace. These are collected in a
    // lightweight reservation pass before step names are assigned so a
    // generated `~N` suffix never takes a name written later in the file.
    reserved_step_names: HashSet<String>,
    // Workflow mode only: the namespaced name step mode assigns to each step,
    // keyed by the step's source span (see `step_names_from_step_mode`).
    // Workflow mode doesn't see every step that step mode does (e.g. steps
    // nested in a step body), so it reuses step mode's names rather than
    // claiming its own; otherwise the two modes could assign the same ID to
    // different function bodies.
    step_mode_step_names: HashMap<(u32, u32), String>,
    // (span lo, span hi, namespaced step name) for every step whose name was
    // claimed via `claim_unique_step_name`, in claim order. Both transform
    // modes must assign the same name to the same source span.
    step_name_assignments: Vec<(u32, u32, String)>,
    // Names of steps declared at module level (as opposed to steps hoisted
    // out of an enclosing function).
    module_level_step_names: HashSet<String>,
    // Module-level bindings created for steps hoisted out of an enclosing
    // function in step mode. Unlike step IDs these aren't durable, so a
    // binding that would collide is simply renamed.
    hoisted_step_bindings: HashSet<String>,
    // Hoisted binding of each object property step in step mode, keyed by
    // (workflow name, parent variable path, claimed property key).
    object_property_step_bindings: HashMap<(String, String, String), String>,
    // Current context: variable name being processed when visiting object properties
    #[allow(dead_code)]
    current_var_context: Option<String>,
    // Track module-level imports to exclude from closure variables
    module_imports: HashSet<String>,
    // Track the current class name for static method transformations
    current_class_name: Option<String>,
    // Track the binding name when a class expression is assigned to a variable
    // e.g., for `var Bash = class _Bash {}`, this would be "Bash"
    // This is needed because the internal class name (_Bash) is not in scope at module level
    current_class_binding_name: Option<String>,
    // True when `current_class_binding_name` was derived from a property key
    // (`exports.Foo = class {}`, `{ Foo: class {} }`) rather than a variable
    // binding. Such names are used for IDs only and are never inserted as the
    // class's own identifier, since that could shadow an unrelated outer `Foo`.
    current_class_binding_from_key: bool,
    // Set by `visit_mut_class_expr` for a module-level class expression whose
    // name resolved; consumed by `visit_mut_expr`, which owns the enclosing
    // `Expr` node and can replace it with the registration IIFE.
    pending_class_expr_registration: Option<PendingClassExpr>,
    // Set while visiting a class declared inside a function (see
    // `WorkflowErrorKind::NestedClass`). `current_class_name` is `None` for
    // such classes so that step methods and custom serialization are reported
    // as errors instead of registering a class that cannot be resolved at
    // module load. Cleared after the first error so a class produces at most
    // one diagnostic.
    current_class_is_nested: bool,
    // Counter for naming anonymous class expressions that have nothing to
    // derive a name from (`foo(class { ... })`): `AnonymousClass1`, ...
    anonymous_class_counter: usize,
    // Track static method steps that need registration after the class declaration
    // (class_name, method_name, step_id, span)
    static_method_step_registrations: Vec<(String, String, String, swc_core::common::Span)>,
    // Track static method workflows that need workflowId assignment and registration
    // (class_name, method_name, workflow_id, span)
    static_method_workflow_registrations: Vec<(String, String, String, swc_core::common::Span)>,
    // Track static step methods to strip from class and assign as properties (workflow mode)
    // (class_name, method_name, step_id)
    static_step_methods_to_strip: Vec<(String, String, String)>,
    // Track instance method steps that need registration after the class declaration
    // (class_name, method_name, step_id, span)
    instance_method_step_registrations: Vec<(String, String, String, swc_core::common::Span)>,
    // Track instance step methods to strip from class and assign as properties (workflow mode)
    // (class_name, method_name, step_id)
    instance_step_methods_to_strip: Vec<(String, String, String)>,
    // Track instance getter steps that need registration after the class declaration (step mode)
    // (class_name, getter_name, step_id, span)
    instance_getter_step_registrations: Vec<(String, String, String, swc_core::common::Span)>,
    // Track instance getter steps to strip from class and define via Object.defineProperty
    // (workflow mode) (class_name, getter_name, step_id)
    instance_getter_steps_to_strip: Vec<(String, String, String)>,
    // Track static getter steps that need registration after the class declaration (step mode)
    // (class_name, getter_name, step_id, span)
    static_getter_step_registrations: Vec<(String, String, String, swc_core::common::Span)>,
    // Track static getter steps to strip from class and define via Object.defineProperty (workflow
    // mode) (class_name, getter_name, step_id)
    static_getter_steps_to_strip: Vec<(String, String, String)>,
    // Track getter step proxy variables that need hoisted var declarations (workflow mode, object
    // literals) (var_name, step_id)
    getter_workflow_proxy_hoists: Vec<(String, String)>,
    // Track classes that need serialization registration (for `this` serialization in static
    // methods) Set of class names that have static step/workflow methods
    classes_needing_serialization: HashSet<String>,
    // Track identifiers that are known to be WORKFLOW_SERIALIZE symbols
    // (local name -> "workflow-serialize" or "workflow-deserialize")
    serialization_symbol_identifiers: HashMap<String, String>,
    // Track identifiers that are bound to require() calls (CommonJS namespace pattern)
    // e.g., `const serde_1 = require("@workflow/serde")` -> {"serde_1"}
    require_namespace_identifiers: HashSet<String>,
    // Track class names for the manifest (preserved copy before drain)
    classes_for_manifest: HashSet<String>,
    // Spans of class expressions that were wrapped in a registration IIFE.
    // Dead-code elimination must keep any declaration whose initializer
    // contains one of these: the registration is a side effect of evaluating
    // the initializer, and the declared binding may be otherwise unused
    // (`const registry = new Map([["point", class { ...serde... }]])`).
    registered_class_expr_spans: HashSet<swc_core::common::Span>,
}

// Structure to track variable names and their access patterns
#[derive(Debug, Clone, PartialEq, Eq)]
struct Name {
    id: Id,
    props: Vec<NameProp>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct NameProp {
    sym: swc_core::atoms::Atom,
    optional: bool,
}

impl From<&Ident> for Name {
    fn from(ident: &Ident) -> Self {
        Name {
            id: ident.to_id(),
            props: vec![],
        }
    }
}

impl TryFrom<&Expr> for Name {
    type Error = ();

    fn try_from(expr: &Expr) -> Result<Self, Self::Error> {
        match expr {
            Expr::Ident(ident) => Ok(Name::from(ident)),
            Expr::Member(member) => {
                if let MemberProp::Ident(prop) = &member.prop {
                    let mut name = Name::try_from(&*member.obj)?;
                    name.props.push(NameProp {
                        sym: prop.sym.clone(),
                        optional: false,
                    });
                    Ok(name)
                } else {
                    Err(())
                }
            }
            Expr::OptChain(opt_chain) => {
                if let OptChainBase::Member(member) = &*opt_chain.base {
                    if let MemberProp::Ident(prop) = &member.prop {
                        let mut name = Name::try_from(&*member.obj)?;
                        name.props.push(NameProp {
                            sym: prop.sym.clone(),
                            optional: opt_chain.optional,
                        });
                        Ok(name)
                    } else {
                        Err(())
                    }
                } else {
                    Err(())
                }
            }
            _ => Err(()),
        }
    }
}

/// Collects all member names referenced within an AST subtree via
/// `this.foo`, `this.#foo`, or `obj.foo` (when `foo` is a known
/// TS-private name) patterns. Used after stripping `"use step"` methods
/// in workflow mode to determine which private class members are still
/// referenced by the remaining body, so unreferenced ones can be
/// dead-code-eliminated.
///
/// Handles both:
/// - JS native private members (`#field`, `#method()`) — stored with `#` prefix to avoid collisions
///   with TS private members of the same name
/// - TypeScript `private` members — stored without prefix; detected via `this.foo` and also
///   `obj.foo` when `foo` is a known TS-private name (to handle same-class access patterns like
///   `static compare(a, b) { return a.x - b.x }`)
struct ClassMemberRefCollector {
    /// All member names referenced. JS native private names are prefixed
    /// with `#` (e.g. `"#foo"`), TS private names are unprefixed (`"foo"`).
    referenced: HashSet<String>,
    /// Known TS-private member names in the current class, so that `a.foo`
    /// accesses (not just `this.foo`) are recognized as references.
    ts_private_names: HashSet<String>,
}

impl ClassMemberRefCollector {
    fn new(ts_private_names: HashSet<String>) -> Self {
        Self {
            referenced: HashSet::new(),
            ts_private_names,
        }
    }

    /// Collects all member names transitively referenced by non-private
    /// (public) members of the class. Private members that are only
    /// referenced by other private members (which are themselves
    /// unreferenced) are NOT included, enabling cascading elimination.
    ///
    /// Algorithm: seed the referenced set from public members, then
    /// iteratively expand by adding references from surviving private
    /// members until the set stabilizes.
    fn collect_from_class_body(body: &[ClassMember]) -> HashSet<String> {
        // Build the set of known TS-private names for the collector
        let ts_private_names: HashSet<String> = body
            .iter()
            .filter_map(|m| match m {
                ClassMember::Method(m) if m.accessibility == Some(Accessibility::Private) => {
                    match &m.key {
                        PropName::Ident(i) => Some(i.sym.to_string()),
                        PropName::Str(s) => Some(s.value.to_string_lossy().to_string()),
                        _ => None,
                    }
                }
                ClassMember::ClassProp(p) if p.accessibility == Some(Accessibility::Private) => {
                    match &p.key {
                        PropName::Ident(i) => Some(i.sym.to_string()),
                        PropName::Str(s) => Some(s.value.to_string_lossy().to_string()),
                        _ => None,
                    }
                }
                _ => None,
            })
            .collect();

        // Phase 1: collect references from all non-private members
        let mut collector = Self::new(ts_private_names);
        for member in body {
            if !Self::is_private_member(member) {
                member.visit_with(&mut collector);
            }
        }

        // Phase 2: iteratively expand — if a private member is referenced,
        // its body may reference other private members
        loop {
            let prev_len = collector.referenced.len();
            for member in body {
                if let Some(name) = Self::private_member_name(member)
                    && collector.referenced.contains(&name) {
                        // This private member survived; scan its body for
                        // references to other private members
                        Self::visit_member_body(member, &mut collector);
                    }
            }
            if collector.referenced.len() == prev_len {
                break; // fixed point reached
            }
        }

        collector.referenced
    }

    /// Visit the body/initializer of a class member for reference collection.
    fn visit_member_body(member: &ClassMember, collector: &mut Self) {
        match member {
            ClassMember::PrivateMethod(m) => {
                if let Some(body) = &m.function.body {
                    body.visit_with(collector);
                }
            }
            ClassMember::PrivateProp(p) => {
                if let Some(value) = &p.value {
                    value.visit_with(collector);
                }
            }
            ClassMember::Method(m) => {
                if let Some(body) = &m.function.body {
                    body.visit_with(collector);
                }
            }
            ClassMember::ClassProp(p) => {
                if let Some(value) = &p.value {
                    value.visit_with(collector);
                }
            }
            _ => {}
        }
    }

    /// Returns true if the member is a private member (JS native or TS).
    fn is_private_member(member: &ClassMember) -> bool {
        matches!(
            member,
            ClassMember::PrivateMethod(_) | ClassMember::PrivateProp(_)
        ) || matches!(member, ClassMember::Method(m) if m.accessibility == Some(Accessibility::Private))
            || matches!(member, ClassMember::ClassProp(p) if p.accessibility == Some(Accessibility::Private))
    }

    /// Returns the canonical name of a private member. JS native private
    /// names are prefixed with `#` to avoid collisions with TS private
    /// members of the same name.
    fn private_member_name(member: &ClassMember) -> Option<String> {
        match member {
            ClassMember::PrivateMethod(m) => Some(format!("#{}", m.key.name)),
            ClassMember::PrivateProp(p) => Some(format!("#{}", p.key.name)),
            ClassMember::Method(m) if m.accessibility == Some(Accessibility::Private) => {
                match &m.key {
                    PropName::Ident(i) => Some(i.sym.to_string()),
                    PropName::Str(s) => Some(s.value.to_string_lossy().to_string()),
                    _ => None,
                }
            }
            ClassMember::ClassProp(p) if p.accessibility == Some(Accessibility::Private) => {
                match &p.key {
                    PropName::Ident(i) => Some(i.sym.to_string()),
                    PropName::Str(s) => Some(s.value.to_string_lossy().to_string()),
                    _ => None,
                }
            }
            _ => None,
        }
    }

    /// Removes unreferenced private class members from a class body.
    /// Call after stripping `"use step"` methods in workflow mode.
    fn retain_referenced_private_members(body: &mut Vec<ClassMember>) {
        let referenced = Self::collect_from_class_body(body);
        body.retain(|member| {
            if let Some(name) = Self::private_member_name(member) {
                referenced.contains(&name)
            } else {
                true
            }
        });
    }
}

impl Visit for ClassMemberRefCollector {
    noop_visit_type!();

    fn visit_member_expr(&mut self, expr: &MemberExpr) {
        match &expr.prop {
            // Native JS private: `this.#foo` — stored as `#foo`
            MemberProp::PrivateName(name) => {
                self.referenced.insert(format!("#{}", name.name));
            }
            // TS private or any ident member access. Track `this.foo` as
            // before, and also track `obj.foo` when `foo` is a known
            // TS-private member of the current class so same-class
            // accesses like `a.x` / `b.x` are not missed.
            MemberProp::Ident(ident) => {
                let name = ident.sym.to_string();
                if matches!(&*expr.obj, Expr::This(_)) || self.ts_private_names.contains(&name) {
                    self.referenced.insert(name);
                }
            }
            _ => {}
        }
        // Continue visiting children, including computed property expressions
        expr.visit_children_with(self);
    }
}

// Visitor to collect closure variables from a nested step function
struct ClosureVariableCollector {
    closure_vars: HashSet<String>,
    local_vars: HashSet<String>,
    params: HashSet<String>,
}

impl ClosureVariableCollector {
    fn new() -> Self {
        Self {
            closure_vars: HashSet::new(),
            local_vars: HashSet::new(),
            params: HashSet::new(),
        }
    }

    fn collect_from_function(
        function: &Function,
        module_imports: &HashSet<String>,
        module_declarations: &HashSet<String>,
    ) -> Vec<String> {
        let mut collector = Self::new();

        // Add module-level imports and declarations to local_vars so they're not considered closure
        // vars
        collector.local_vars.extend(module_imports.iter().cloned());
        collector
            .local_vars
            .extend(module_declarations.iter().cloned());

        // Collect parameters
        for param in &function.params {
            collector.collect_param_names(&param.pat);
        }

        // Visit function body to collect references and declarations
        if let Some(body) = &function.body {
            collector.collect_from_block_stmt(body);
        }

        // Return closure vars sorted for deterministic output
        let mut vars: Vec<String> = collector.closure_vars.into_iter().collect();
        vars.sort();
        vars
    }

    fn collect_from_arrow_expr(
        arrow: &ArrowExpr,
        module_imports: &HashSet<String>,
        module_declarations: &HashSet<String>,
    ) -> Vec<String> {
        let mut collector = Self::new();

        // Add module-level imports and declarations to local_vars so they're not considered closure
        // vars
        collector.local_vars.extend(module_imports.iter().cloned());
        collector
            .local_vars
            .extend(module_declarations.iter().cloned());

        // Collect parameters
        for param in &arrow.params {
            collector.collect_param_names(param);
        }

        // Visit arrow body
        match &*arrow.body {
            arrow_block!(block) => {
                collector.collect_from_block_stmt(block);
            }
            ArrowBody::Expr(expr) => {
                collector.collect_from_expr(expr);
            }
        }

        // Return closure vars sorted for deterministic output
        let mut vars: Vec<String> = collector.closure_vars.into_iter().collect();
        vars.sort();
        vars
    }

    fn collect_param_names(&mut self, pat: &Pat) {
        match pat {
            Pat::Ident(ident) => {
                self.params.insert(ident.id.sym.to_string());
            }
            Pat::Array(array) => {
                for elem in array.elems.iter().flatten() {
                    self.collect_param_names(elem);
                }
            }
            Pat::Object(obj) => {
                for prop in &obj.props {
                    match prop {
                        ObjectPatProp::KeyValue(kv) => {
                            self.collect_param_names(&kv.value);
                        }
                        ObjectPatProp::Assign(assign) => {
                            self.params.insert(assign.key.id.sym.to_string());
                        }
                        ObjectPatProp::Rest(rest) => {
                            self.collect_param_names(&rest.arg);
                        }
                    }
                }
            }
            Pat::Rest(rest) => {
                self.collect_param_names(&rest.arg);
            }
            Pat::Assign(assign) => {
                self.collect_param_names(&assign.left);
            }
            _ => {}
        }
    }

    fn collect_from_block_stmt(&mut self, block: &impl Stmts) {
        for stmt in block.stmts() {
            self.collect_from_stmt(stmt);
        }
    }

    fn collect_from_stmt(&mut self, stmt: &Stmt) {
        match stmt {
            Stmt::Decl(decl) => {
                match decl {
                    Decl::Var(var_decl) => {
                        for declarator in &var_decl.decls {
                            // Collect the declared variable names
                            self.collect_declared_names(&declarator.name);
                            // Then collect references in the initializer
                            if let Some(init) = &declarator.init {
                                self.collect_from_expr(init);
                            }
                        }
                    }
                    Decl::Fn(fn_decl) => {
                        self.local_vars.insert(fn_decl.ident.sym.to_string());
                        // Walk into nested function bodies to find closure vars from the outer
                        // scope.
                        for param in &fn_decl.function.params {
                            self.collect_param_names(&param.pat);
                        }
                        if let Some(body) = &fn_decl.function.body {
                            self.collect_from_block_stmt(body);
                        }
                    }
                    Decl::Class(class_decl) => {
                        self.local_vars.insert(class_decl.ident.sym.to_string());
                        // Walk class body — reuse the same logic as Expr::Class
                        if let Some(super_class) = &class_decl.class.super_class {
                            self.collect_from_expr(super_class);
                        }
                        for member in &class_decl.class.body {
                            match member {
                                ClassMember::Method(method) => {
                                    for param in &method.function.params {
                                        self.collect_param_names(&param.pat);
                                    }
                                    if let Some(body) = &method.function.body {
                                        self.collect_from_block_stmt(body);
                                    }
                                }
                                ClassMember::ClassProp(prop) => {
                                    if let Some(value) = &prop.value {
                                        self.collect_from_expr(value);
                                    }
                                }
                                ClassMember::PrivateProp(prop) => {
                                    if let Some(value) = &prop.value {
                                        self.collect_from_expr(value);
                                    }
                                }
                                ClassMember::Constructor(ctor) => {
                                    for param in &ctor.params {
                                        match param {
                                            ParamOrTsParamProp::Param(p) => {
                                                self.collect_param_names(&p.pat);
                                            }
                                            ParamOrTsParamProp::TsParamProp(ts_param) => {
                                                match &ts_param.param {
                                                    TsParamPropParam::Ident(i) => {
                                                        self.local_vars
                                                            .insert(i.id.sym.to_string());
                                                    }
                                                    TsParamPropParam::Assign(a) => {
                                                        self.collect_declared_names(&a.left);
                                                        self.collect_from_expr(&a.right);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    if let Some(body) = &ctor.body {
                                        self.collect_from_block_stmt(body);
                                    }
                                }
                                ClassMember::StaticBlock(block) => {
                                    self.collect_from_block_stmt(&block.body);
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
            }
            Stmt::Expr(expr_stmt) => {
                self.collect_from_expr(&expr_stmt.expr);
            }
            Stmt::If(if_stmt) => {
                self.collect_from_expr(&if_stmt.test);
                self.collect_from_stmt(&if_stmt.cons);
                if let Some(alt) = &if_stmt.alt {
                    self.collect_from_stmt(alt);
                }
            }
            Stmt::Return(ret_stmt) => {
                if let Some(arg) = &ret_stmt.arg {
                    self.collect_from_expr(arg);
                }
            }
            Stmt::Block(block) => {
                self.collect_from_block_stmt(block);
            }
            Stmt::For(for_stmt) => {
                if let Some(init) = &for_stmt.init {
                    match init {
                        VarDeclOrExpr::VarDecl(var_decl) => {
                            for declarator in &var_decl.decls {
                                self.collect_declared_names(&declarator.name);
                                if let Some(init) = &declarator.init {
                                    self.collect_from_expr(init);
                                }
                            }
                        }
                        VarDeclOrExpr::Expr(expr) => {
                            self.collect_from_expr(expr);
                        }
                    }
                }
                if let Some(test) = &for_stmt.test {
                    self.collect_from_expr(test);
                }
                if let Some(update) = &for_stmt.update {
                    self.collect_from_expr(update);
                }
                self.collect_from_stmt(&for_stmt.body);
            }
            Stmt::While(while_stmt) => {
                self.collect_from_expr(&while_stmt.test);
                self.collect_from_stmt(&while_stmt.body);
            }
            Stmt::DoWhile(do_while) => {
                self.collect_from_stmt(&do_while.body);
                self.collect_from_expr(&do_while.test);
            }
            Stmt::Throw(throw_stmt) => {
                self.collect_from_expr(&throw_stmt.arg);
            }
            Stmt::Try(try_stmt) => {
                self.collect_from_block_stmt(&try_stmt.block);
                if let Some(catch_clause) = &try_stmt.handler {
                    // The catch parameter introduces a local binding
                    if let Some(param) = &catch_clause.param {
                        self.collect_declared_names(param);
                    }
                    self.collect_from_block_stmt(&catch_clause.body);
                }
                if let Some(finalizer) = &try_stmt.finalizer {
                    self.collect_from_block_stmt(finalizer);
                }
            }
            Stmt::Switch(switch_stmt) => {
                self.collect_from_expr(&switch_stmt.discriminant);
                for case in &switch_stmt.cases {
                    if let Some(test) = &case.test {
                        self.collect_from_expr(test);
                    }
                    for stmt in &case.cons {
                        self.collect_from_stmt(stmt);
                    }
                }
            }
            Stmt::ForIn(for_in) => {
                match &for_in.left {
                    ForHead::VarDecl(var_decl) => {
                        for declarator in &var_decl.decls {
                            self.collect_declared_names(&declarator.name);
                        }
                    }
                    ForHead::Pat(pat) => {
                        // Pattern used as assignment target (e.g., `for (x in obj)`)
                        if let Pat::Ident(ident) = &**pat {
                            self.collect_from_ident_binding(&ident.id);
                        }
                    }
                    _ => {}
                }
                self.collect_from_expr(&for_in.right);
                self.collect_from_stmt(&for_in.body);
            }
            Stmt::ForOf(for_of) => {
                match &for_of.left {
                    ForHead::VarDecl(var_decl) => {
                        for declarator in &var_decl.decls {
                            self.collect_declared_names(&declarator.name);
                        }
                    }
                    ForHead::Pat(pat) => {
                        if let Pat::Ident(ident) = &**pat {
                            self.collect_from_ident_binding(&ident.id);
                        }
                    }
                    _ => {}
                }
                self.collect_from_expr(&for_of.right);
                self.collect_from_stmt(&for_of.body);
            }
            Stmt::Labeled(labeled) => {
                self.collect_from_stmt(&labeled.body);
            }
            _ => {}
        }
    }

    fn collect_declared_names(&mut self, pat: &Pat) {
        match pat {
            Pat::Ident(ident) => {
                self.local_vars.insert(ident.id.sym.to_string());
            }
            Pat::Array(array) => {
                for elem in array.elems.iter().flatten() {
                    self.collect_declared_names(elem);
                }
            }
            Pat::Object(obj) => {
                for prop in &obj.props {
                    match prop {
                        ObjectPatProp::KeyValue(kv) => {
                            self.collect_declared_names(&kv.value);
                        }
                        ObjectPatProp::Assign(assign) => {
                            self.local_vars.insert(assign.key.id.sym.to_string());
                        }
                        ObjectPatProp::Rest(rest) => {
                            self.collect_declared_names(&rest.arg);
                        }
                    }
                }
            }
            Pat::Rest(rest) => {
                self.collect_declared_names(&rest.arg);
            }
            Pat::Assign(assign) => {
                self.collect_declared_names(&assign.left);
            }
            _ => {}
        }
    }

    fn collect_from_expr(&mut self, expr: &Expr) {
        match expr {
            Expr::Ident(ident) => {
                let name = ident.sym.to_string();
                // Only add as closure var if it's not a parameter or local var
                if !self.params.contains(&name) && !self.local_vars.contains(&name) {
                    // Filter out known globals
                    if !is_global_identifier(&name) {
                        self.closure_vars.insert(name);
                    }
                }
            }
            Expr::Call(call) => {
                if let Callee::Expr(callee) = &call.callee {
                    self.collect_from_expr(callee);
                }
                for arg in &call.args {
                    self.collect_from_expr(&arg.expr);
                }
            }
            Expr::Member(member) => {
                self.collect_from_expr(&member.obj);
            }
            Expr::Bin(bin) => {
                self.collect_from_expr(&bin.left);
                self.collect_from_expr(&bin.right);
            }
            Expr::Unary(unary) => {
                self.collect_from_expr(&unary.arg);
            }
            Expr::Cond(cond) => {
                self.collect_from_expr(&cond.test);
                self.collect_from_expr(&cond.cons);
                self.collect_from_expr(&cond.alt);
            }
            Expr::Array(array) => {
                for elem in array.elems.iter().flatten() {
                    self.collect_from_expr(&elem.expr);
                }
            }
            Expr::Object(obj) => {
                for prop in &obj.props {
                    match prop {
                        PropOrSpread::Prop(prop) => {
                            match &**prop {
                                Prop::Shorthand(ident) => {
                                    // { foo } is shorthand for { foo: foo }
                                    let name = ident.sym.to_string();
                                    if !self.params.contains(&name)
                                        && !self.local_vars.contains(&name)
                                        && !is_global_identifier(&name) {
                                            self.closure_vars.insert(name);
                                        }
                                }
                                Prop::KeyValue(kv) => {
                                    // Check computed key expressions (e.g., { [expr]: value })
                                    if let PropName::Computed(computed) = &kv.key {
                                        self.collect_from_expr(&computed.expr);
                                    }
                                    self.collect_from_expr(&kv.value);
                                }
                                Prop::Assign(assign) => {
                                    // { key = default } — collect the default value expression
                                    self.collect_from_expr(&assign.value);
                                }
                                Prop::Method(method) => {
                                    // Walk into method bodies to find closure vars from the outer
                                    // scope.
                                    for param in &method.function.params {
                                        self.collect_param_names(&param.pat);
                                    }
                                    if let Some(body) = &method.function.body {
                                        self.collect_from_block_stmt(body);
                                    }
                                }
                                Prop::Getter(getter) => {
                                    if let Some(body) = getter_body(getter) {
                                        self.collect_from_block_stmt(body);
                                    }
                                }
                                Prop::Setter(setter) => {
                                    if let Some(param) = setter_param(setter) {
                                        self.collect_declared_names(param);
                                    }
                                    if let Some(body) = setter_body(setter) {
                                        self.collect_from_block_stmt(body);
                                    }
                                }
                            }
                        }
                        PropOrSpread::Spread(spread) => {
                            self.collect_from_expr(&spread.expr);
                        }
                    }
                }
            }
            Expr::Paren(paren) => {
                self.collect_from_expr(&paren.expr);
            }
            Expr::Tpl(tpl) => {
                for expr in &tpl.exprs {
                    self.collect_from_expr(expr);
                }
            }
            Expr::TaggedTpl(tagged) => {
                self.collect_from_expr(&tagged.tag);
                for expr in &tagged.tpl.exprs {
                    self.collect_from_expr(expr);
                }
            }
            Expr::Arrow(arrow) => {
                // Walk into nested arrow bodies to find closure vars from the outer scope.
                // Add the arrow's own params to local_vars so they don't get captured.
                for param in &arrow.params {
                    self.collect_declared_names(param);
                }
                match &*arrow.body {
                    arrow_block!(block) => {
                        self.collect_from_block_stmt(block);
                    }
                    ArrowBody::Expr(expr) => {
                        self.collect_from_expr(expr);
                    }
                }
            }
            Expr::Fn(fn_expr) => {
                // Walk into nested function bodies to find closure vars from the outer scope.
                // Add the function's own params and name to local_vars so they don't get captured.
                if let Some(ident) = &fn_expr.ident {
                    self.local_vars.insert(ident.sym.to_string());
                }
                for param in &fn_expr.function.params {
                    self.collect_param_names(&param.pat);
                }
                if let Some(body) = &fn_expr.function.body {
                    self.collect_from_block_stmt(body);
                }
            }
            Expr::Assign(assign) => {
                self.collect_from_expr(&assign.right);
                // Also check the left side for references (e.g., obj.prop = value)
                if let AssignTarget::Simple(simple) = &assign.left {
                    match simple {
                        SimpleAssignTarget::Ident(ident) => {
                            // This is an assignment to a variable, check if it's a closure var
                            self.collect_from_ident_binding(&ident.id);
                        }
                        SimpleAssignTarget::Member(member) => {
                            self.collect_from_expr(&member.obj);
                        }
                        _ => {}
                    }
                }
            }
            Expr::Update(update) => {
                self.collect_from_expr(&update.arg);
            }
            Expr::Await(await_expr) => {
                self.collect_from_expr(&await_expr.arg);
            }
            Expr::New(new_expr) => {
                self.collect_from_expr(&new_expr.callee);
                if let Some(args) = &new_expr.args {
                    for arg in args {
                        self.collect_from_expr(&arg.expr);
                    }
                }
            }
            Expr::Seq(seq) => {
                for expr in &seq.exprs {
                    self.collect_from_expr(expr);
                }
            }
            Expr::Yield(yield_expr) => {
                if let Some(arg) = &yield_expr.arg {
                    self.collect_from_expr(arg);
                }
            }
            Expr::OptChain(opt_chain) => match &*opt_chain.base {
                OptChainBase::Member(member) => {
                    self.collect_from_expr(&member.obj);
                }
                OptChainBase::Call(call) => {
                    self.collect_from_expr(&call.callee);
                    for arg in &call.args {
                        self.collect_from_expr(&arg.expr);
                    }
                }
            },
            Expr::Class(class_expr) => {
                // Walk into class body to find closure vars from the outer scope.
                if let Some(super_class) = &class_expr.class.super_class {
                    self.collect_from_expr(super_class);
                }
                for member in &class_expr.class.body {
                    match member {
                        ClassMember::Method(method) => {
                            for param in &method.function.params {
                                self.collect_param_names(&param.pat);
                            }
                            if let Some(body) = &method.function.body {
                                self.collect_from_block_stmt(body);
                            }
                        }
                        ClassMember::ClassProp(prop) => {
                            if let Some(value) = &prop.value {
                                self.collect_from_expr(value);
                            }
                        }
                        ClassMember::Constructor(ctor) => {
                            for param in &ctor.params {
                                match param {
                                    ParamOrTsParamProp::Param(p) => {
                                        self.collect_param_names(&p.pat);
                                    }
                                    ParamOrTsParamProp::TsParamProp(ts_param) => {
                                        match &ts_param.param {
                                            TsParamPropParam::Ident(i) => {
                                                self.local_vars.insert(i.id.sym.to_string());
                                            }
                                            TsParamPropParam::Assign(a) => {
                                                self.collect_declared_names(&a.left);
                                                self.collect_from_expr(&a.right);
                                            }
                                        }
                                    }
                                }
                            }
                            if let Some(body) = &ctor.body {
                                self.collect_from_block_stmt(body);
                            }
                        }
                        ClassMember::PrivateProp(prop) => {
                            if let Some(value) = &prop.value {
                                self.collect_from_expr(value);
                            }
                        }
                        ClassMember::StaticBlock(block) => {
                            self.collect_from_block_stmt(&block.body);
                        }
                        _ => {}
                    }
                }
            }
            // TypeScript expression wrappers — visit the inner expression
            Expr::TsAs(e) => self.collect_from_expr(&e.expr),
            Expr::TsNonNull(e) => self.collect_from_expr(&e.expr),
            Expr::TsTypeAssertion(e) => self.collect_from_expr(&e.expr),
            Expr::TsConstAssertion(e) => self.collect_from_expr(&e.expr),
            Expr::TsInstantiation(e) => self.collect_from_expr(&e.expr),
            Expr::TsSatisfies(e) => self.collect_from_expr(&e.expr),
            _ => {
                // Remaining variants that are safe to skip:
                // - Expr::This (keyword)
                // - Expr::Lit (literal values)
                // - Expr::SuperProp (super keyword)
                // - Expr::MetaProp (new.target, import.meta)
                // - Expr::PrivateName (#foo)
                // - Expr::Invalid (error recovery)
                // - Expr::JSX* (JSX — stripped before this plugin runs)
            }
        }
    }

    fn collect_from_ident_binding(&mut self, ident: &Ident) {
        let name = ident.sym.to_string();
        if !self.params.contains(&name) && !self.local_vars.contains(&name)
            && !is_global_identifier(&name) {
                self.closure_vars.insert(name);
            }
    }
}

fn is_global_identifier(name: &str) -> bool {
    matches!(
        name,
        // `arguments` is a per-function intrinsic binding, not a closure
        // variable. Treat it as a global so the closure-variable collector
        // doesn't try to serialize it and the hoisted body doesn't end up
        // with `const { arguments } = ...` (which is a syntax error in
        // strict mode anyway). Hoisted `function`-form steps see their own
        // `arguments` reflecting the positional args passed via
        // `stepFn.apply(thisVal, args)`.
        "arguments"
            | "console"
            | "process"
            | "global"
            | "globalThis"
            | "window"
            | "document"
            | "Array"
            | "Object"
            | "String"
            | "Number"
            | "Boolean"
            | "Date"
            | "Math"
            | "JSON"
            | "Promise"
            | "Symbol"
            | "Error"
            | "TypeError"
            | "ReferenceError"
            | "SyntaxError"
            | "RegExp"
            | "Map"
            | "Set"
            | "WeakMap"
            | "WeakSet"
            | "parseInt"
            | "parseFloat"
            | "isNaN"
            | "isFinite"
            | "encodeURI"
            | "decodeURI"
            | "encodeURIComponent"
            | "decodeURIComponent"
            | "undefined"
            | "null"
            | "true"
            | "false"
            | "NaN"
            | "Infinity"
            | "setTimeout"
            | "setInterval"
            | "clearTimeout"
            | "clearInterval"
            | "fetch"
            | "Response"
            | "Request"
            | "Headers"
            | "URL"
            | "URLSearchParams"
            | "TextEncoder"
            | "TextDecoder"
            | "Buffer"
            | "Uint8Array"
            | "Int8Array"
            | "Uint16Array"
            | "Int16Array"
            | "Uint32Array"
            | "Int32Array"
            | "Float32Array"
            | "Float64Array"
            | "BigInt"
            | "BigInt64Array"
            | "BigUint64Array"
            | "DataView"
            | "ArrayBuffer"
            | "SharedArrayBuffer"
            | "ReadableStream"
            | "WritableStream"
            | "TransformStream"
            | "Blob"
            | "File"
            | "FormData"
            | "AbortController"
            | "AbortSignal"
            | "EventTarget"
            | "Event"
            | "MessageChannel"
            | "MessagePort"
            | "Atomics"
            | "Proxy"
            | "Reflect"
            | "Intl"
            | "WebAssembly"
            | "queueMicrotask"
            | "structuredClone"
            | "atob"
            | "btoa"
            | "crypto"
            | "performance"
            | "navigator"
            | "require"
            | "module"
            | "exports"
            | "__dirname"
            | "__filename"
    )
}

// Visitor to normalize the SyntaxContext of closure variables in a function body.
// This ensures that identifiers in the body match the ones we create in the
// closure destructuring pattern (which use SyntaxContext::empty()).
struct ClosureVariableNormalizer {
    closure_vars: HashSet<String>,
}

impl ClosureVariableNormalizer {
    fn new(closure_vars: &[String]) -> Self {
        Self {
            closure_vars: closure_vars.iter().cloned().collect(),
        }
    }

    fn normalize_function_body(closure_vars: &[String], body: &mut FnBody) {
        let mut normalizer = Self::new(closure_vars);
        body.visit_mut_with(&mut normalizer);
    }
}

impl VisitMut for ClosureVariableNormalizer {
    fn visit_mut_ident(&mut self, ident: &mut Ident) {
        if self.closure_vars.contains(&ident.sym.to_string()) {
            // Replace with a new identifier that has SyntaxContext::empty()
            // This ensures it matches the destructuring pattern we create
            *ident = Ident::new(ident.sym.clone(), ident.span, SyntaxContext::empty());
        }
    }

    // Don't descend into nested functions - their closure vars are handled separately
    fn visit_mut_function(&mut self, _: &mut Function) {}
    fn visit_mut_arrow_expr(&mut self, _: &mut ArrowExpr) {}

    // Object-literal getters and setters are not functions here (see `compat`).
    fn visit_mut_getter_prop(&mut self, getter: &mut GetterProp) {
        visit_mut_getter_children(getter, self);
    }
    fn visit_mut_setter_prop(&mut self, setter: &mut SetterProp) {
        visit_mut_setter_children(setter, self);
    }

    noop_visit_mut_type!();
}

// Visitor that detects whether an arrow-function body references its lexical
// `this` (i.e. a `this` whose binding comes from an enclosing function/method).
//
// Arrow functions inherit `this` lexically; regular `function` expressions and
// methods introduce their own `this` binding. So when scanning an arrow body
// we recurse into nested arrows but stop at non-arrow function/method/class
// member boundaries (a `this` inside one of those is bound by the inner
// function, not by the outer scope).
//
// Class bodies are also boundaries: `this` inside class property initializers,
// methods, getters/setters, constructors, and static blocks is bound to the
// class instance/static class, not to the enclosing arrow. We still traverse
// `extends` expressions and computed-key expressions because those are
// evaluated in the surrounding scope.
struct LexicalThisDetector {
    found: bool,
}

impl LexicalThisDetector {
    fn new() -> Self {
        Self { found: false }
    }

    fn detect_in_arrow(arrow: &ArrowExpr) -> bool {
        let mut detector = Self::new();
        // Walk both params (default values, destructuring initializers can
        // contain `this`, e.g. `(x = this.foo) => ...`) and the body.
        for param in &arrow.params {
            param.visit_with(&mut detector);
        }
        arrow.body.visit_with(&mut detector);
        detector.found
    }
}

impl Visit for LexicalThisDetector {
    noop_visit_type!();

    fn visit_this_expr(&mut self, _: &ThisExpr) {
        self.found = true;
    }

    // Do not descend into nested non-arrow functions / methods / getters /
    // setters / constructors / class static blocks — those introduce their
    // own `this` binding.
    fn visit_function(&mut self, _: &Function) {}
    fn visit_constructor(&mut self, _: &Constructor) {}
    fn visit_getter_prop(&mut self, _: &GetterProp) {}
    fn visit_setter_prop(&mut self, _: &SetterProp) {}
    fn visit_method_prop(&mut self, _: &MethodProp) {}
    fn visit_class_method(&mut self, _: &ClassMethod) {}
    fn visit_private_method(&mut self, _: &PrivateMethod) {}
    fn visit_static_block(&mut self, _: &StaticBlock) {}

    // Class declarations / expressions: `this` inside a class body member is
    // bound to the class instance/static class, not the enclosing arrow. We
    // still need to visit `extends` clauses and computed property keys
    // because those are evaluated in the outer scope.
    fn visit_class(&mut self, class: &Class) {
        if let Some(super_class) = &class.super_class {
            super_class.visit_with(self);
        }
        for member in &class.body {
            // For each member, only walk the parts evaluated in the outer
            // scope (computed keys); the value/body is evaluated with `this`
            // bound to the class.
            match member {
                ClassMember::ClassProp(p) => {
                    if let PropName::Computed(computed) = &p.key {
                        computed.expr.visit_with(self);
                    }
                }
                ClassMember::PrivateProp(_) => { /* private name keys are not expressions */ }
                ClassMember::Method(m) => {
                    if let PropName::Computed(computed) = &m.key {
                        computed.expr.visit_with(self);
                    }
                }
                ClassMember::PrivateMethod(_) => { /* private name keys are not expressions */ }
                ClassMember::Constructor(c) => {
                    if let PropName::Computed(computed) = &c.key {
                        computed.expr.visit_with(self);
                    }
                }
                ClassMember::StaticBlock(_) => { /* `this` inside is class itself */ }
                ClassMember::Empty(_)
                | ClassMember::TsIndexSignature(_)
                | ClassMember::AutoAccessor(_) => {}
            }
        }
    }
}

impl StepTransform {
    fn process_stmt(&mut self, stmt: &mut Stmt) {
        match stmt {
            Stmt::Decl(Decl::Fn(fn_decl)) => {
                let fn_name = fn_decl.ident.sym.to_string();
                tracing::trace!(
                    "process_stmt fn {} has_step={} async={} in_workflow={} in_module={}",
                    fn_name,
                    self.has_use_step_directive(&fn_decl.function.body),
                    fn_decl.function.is_async,
                    self.in_workflow_function,
                    self.in_module_level
                );

                if self.should_transform_function(&fn_decl.function, false) {
                    self.insert_step_function_name(fn_name.clone());

                    if !self.in_module_level {
                        match self.mode {
                            TransformMode::Step => {
                                // Clone the function and remove the directive before hoisting
                                let mut cloned_function = fn_decl.function.clone();
                                self.remove_use_step_directive(&mut cloned_function.body);

                                // Collect closure variables
                                let closure_vars = ClosureVariableCollector::collect_from_function(
                                    &cloned_function,
                                    &self.module_imports,
                                    &self.declared_identifiers,
                                );

                                let fn_expr = FnExpr {
                                    ident: Some(fn_decl.ident.clone()),
                                    function: cloned_function,
                                };
                                self.push_nested_step_function((
                                    fn_name.clone(),
                                    fn_expr,
                                    fn_decl.function.span,
                                    closure_vars,
                                    false, // Regular function, not arrow
                                    self.current_parent_function_name
                                        .clone()
                                        .unwrap_or_default(),
                                    false, // Regular functions have their own `this`
                                ));

                                // Keep the original function declaration with the directive
                                // stripped, so that direct (non-workflow) calls work with normal
                                // closure semantics. The hoisted copy (with
                                // __private_getClosureVars) is registered separately.
                                self.remove_use_step_directive(&mut fn_decl.function.body);
                            }
                            TransformMode::Workflow => {
                                // Use current_parent_function_name to match step mode's ID
                                // generation
                                let parent_workflow = self
                                    .current_parent_function_name
                                    .clone()
                                    .unwrap_or_default();
                                let step_fn_name = self.record_nested_step_name(
                                    &fn_name,
                                    &parent_workflow,
                                    fn_decl.function.span,
                                );
                                let step_id = self.create_id(
                                    Some(&step_fn_name),
                                    fn_decl.function.span,
                                    false,
                                );

                                // Collect closure variables
                                let closure_vars = ClosureVariableCollector::collect_from_function(
                                    &fn_decl.function,
                                    &self.module_imports,
                                    &self.declared_identifiers,
                                );
                                let proxy_ref =
                                    self.create_step_proxy_reference(&step_id, &closure_vars);

                                let var_decl = Decl::Var(Box::new(VarDecl {
                                    span: DUMMY_SP,
                                    ctxt: SyntaxContext::empty(),
                                    kind: VarDeclKind::Var,
                                    decls: vec![VarDeclarator {
                                        span: DUMMY_SP,
                                        name: Pat::Ident(BindingIdent {
                                            id: Ident::new(
                                                fn_name.into(),
                                                DUMMY_SP,
                                                SyntaxContext::empty(),
                                            ),
                                            type_ann: None,
                                        }),
                                        init: Some(Box::new(proxy_ref)),
                                        definite: false,
                                    }],
                                    declare: false,
                                }));

                                *stmt = Stmt::Decl(var_decl);
                            }
                            TransformMode::Detect => {}
                        }
                    } else {
                        match self.mode {
                            TransformMode::Step => {
                                self.remove_use_step_directive(&mut fn_decl.function.body);
                                self.create_registration_call(&fn_name, fn_decl.function.span);
                                stmt.visit_mut_children_with(self);
                            }
                            TransformMode::Workflow => {
                                self.remove_use_step_directive(&mut fn_decl.function.body);
                                if let Some(body) = &mut fn_decl.function.body {
                                    let step_id = self.create_id(
                                        Some(&fn_name),
                                        fn_decl.function.span,
                                        false,
                                    );
                                    let mut proxy_call = self.create_step_proxy(&step_id);
                                    if let Expr::Call(call) = &mut proxy_call {
                                        call.args = fn_decl
                                            .function
                                            .params
                                            .iter()
                                            .map(|param| ExprOrSpread {
                                                spread: if matches!(param.pat, Pat::Rest(_)) {
                                                    Some(DUMMY_SP)
                                                } else {
                                                    None
                                                },
                                                expr: Box::new(self.pat_to_expr(&param.pat)),
                                            })
                                            .collect();
                                    }
                                    body.stmts = vec![Stmt::Return(ReturnStmt {
                                        span: DUMMY_SP,
                                        arg: Some(Box::new(proxy_call)),
                                    })];
                                }
                            }
                            TransformMode::Detect => {}
                        }
                    }
                } else if self.should_transform_workflow_function(&fn_decl.function, false) {
                    self.workflow_function_names.insert(fn_name.clone());
                    let fn_span = fn_decl.function.span;

                    match self.mode {
                        TransformMode::Step => {
                            // First visit children to process nested step functions
                            // This must happen BEFORE replacing the body so nested steps are
                            // hoisted
                            stmt.visit_mut_children_with(self);

                            // After processing nested steps, re-extract fn_decl and replace
                            // workflow body with throw error
                            if let Stmt::Decl(Decl::Fn(fn_decl)) = stmt {
                                self.remove_use_workflow_directive(&mut fn_decl.function.body);
                                if let Some(body) = &mut fn_decl.function.body {
                                    let error_msg = format!(
                                        "You attempted to execute workflow {} function directly. \
                                         To start a workflow, use start({}) from workflow/api",
                                        fn_name, fn_name
                                    );
                                    let error_expr = Expr::New(NewExpr {
                                        span: DUMMY_SP,
                                        ctxt: SyntaxContext::empty(),
                                        callee: Box::new(Expr::Ident(Ident::new(
                                            "Error".into(),
                                            DUMMY_SP,
                                            SyntaxContext::empty(),
                                        ))),
                                        args: Some(vec![ExprOrSpread {
                                            spread: None,
                                            expr: Box::new(Expr::Lit(Lit::Str(Str {
                                                span: DUMMY_SP,
                                                value: error_msg.into(),
                                                raw: None,
                                            }))),
                                        }]),
                                        type_args: None,
                                    });
                                    body.stmts = vec![Stmt::Throw(ThrowStmt {
                                        span: DUMMY_SP,
                                        arg: Box::new(error_expr),
                                    })];
                                }
                            }
                            self.workflow_functions_needing_id
                                .push((fn_name.clone(), fn_span));
                        }
                        TransformMode::Workflow => {
                            self.remove_use_workflow_directive(&mut fn_decl.function.body);
                            stmt.visit_mut_children_with(self);
                        }
                        TransformMode::Detect => {}
                    }
                } else {
                    stmt.visit_mut_children_with(self);
                }
            }
            Stmt::Decl(Decl::Var(var_decl)) => {
                // Check if any declarators contain arrow functions with object literal bodies
                for declarator in &mut var_decl.decls {
                    if let Some(init) = &mut declarator.init
                        && let Pat::Ident(binding) = &declarator.name {
                            let name = binding.id.sym.to_string();

                            // Check if the initializer is an arrow function with object literal
                            // body
                            if let Expr::Arrow(arrow_expr) = &mut **init
                                && let ArrowBody::Expr(expr) = &mut *arrow_expr.body {
                                    // Handle both direct object literals and parenthesized ones
                                    let obj_lit_mut = match &mut **expr {
                                        Expr::Object(obj) => Some(obj),
                                        Expr::Paren(paren) => {
                                            if let Expr::Object(obj) = &mut *paren.expr {
                                                Some(obj)
                                            } else {
                                                None
                                            }
                                        }
                                        _ => None,
                                    };

                                    if let Some(obj_lit) = obj_lit_mut {
                                        self.process_object_properties_for_step_functions(
                                            obj_lit, &name,
                                        );
                                    }
                                }
                        }
                }
                stmt.visit_mut_children_with(self);
            }
            _ => {
                stmt.visit_mut_children_with(self);
            }
        }
    }
    pub fn new(mode: TransformMode, filename: String, module_specifier: Option<String>) -> Self {
        Self {
            mode,
            filename,
            module_specifier,
            has_file_step_directive: false,
            has_file_workflow_directive: false,
            step_function_names: HashSet::new(),
            workflow_function_names: HashSet::new(),
            workflow_export_to_const_name: HashMap::new(),
            registered_functions: HashSet::new(),
            names: Vec::new(),
            should_track_names: false,
            in_module_level: true,
            in_callee: false,
            in_step_function: false,
            in_workflow_function: false,
            current_workflow_function_name: None,
            current_parent_function_name: None,
            workflow_exports_to_expand: Vec::new(),
            workflow_functions_needing_id: Vec::new(),
            step_functions_needing_id: Vec::new(),
            step_exports_to_convert: Vec::new(),
            default_exports_to_replace: Vec::new(),
            default_workflow_exports: Vec::new(),
            default_class_exports: Vec::new(),
            declared_identifiers: HashSet::new(),
            object_property_step_functions: Vec::new(),
            nested_step_functions: Vec::new(),
            anonymous_fn_counter: 0,
            object_property_workflow_conversions: Vec::new(),
            nested_step_local_names: HashSet::new(),
            nested_step_full_names: HashSet::new(),
            claimed_step_names: HashSet::new(),
            reserved_step_names: HashSet::new(),
            step_mode_step_names: HashMap::new(),
            module_level_step_names: HashSet::new(),
            step_name_assignments: Vec::new(),
            hoisted_step_bindings: HashSet::new(),
            object_property_step_bindings: HashMap::new(),
            current_var_context: None,
            module_imports: HashSet::new(),
            current_class_name: None,
            current_class_binding_name: None,
            current_class_binding_from_key: false,
            pending_class_expr_registration: None,
            current_class_is_nested: false,
            anonymous_class_counter: 0,
            static_method_step_registrations: Vec::new(),
            static_method_workflow_registrations: Vec::new(),
            static_step_methods_to_strip: Vec::new(),
            instance_method_step_registrations: Vec::new(),
            instance_step_methods_to_strip: Vec::new(),
            instance_getter_step_registrations: Vec::new(),
            instance_getter_steps_to_strip: Vec::new(),
            static_getter_step_registrations: Vec::new(),
            static_getter_steps_to_strip: Vec::new(),
            getter_workflow_proxy_hoists: Vec::new(),
            classes_needing_serialization: HashSet::new(),
            serialization_symbol_identifiers: HashMap::new(),
            require_namespace_identifiers: HashSet::new(),
            classes_for_manifest: HashSet::new(),
            registered_class_expr_spans: HashSet::new(),
        }
    }

    // Get the module path to use for ID generation.
    // Uses the module_specifier if provided, otherwise falls back to "./{filename}" format.
    fn get_module_path(&self) -> String {
        naming::get_module_path(self.module_specifier.as_deref(), &self.filename)
    }

    // Create an identifier by combining module path and function name or line number
    // with appropriate prefix based on function type
    /// Compute the namespaced step name for a nested step extracted from a
    /// workflow function, and record the mapping so that the
    /// `__internal_workflows` manifest emits the same step ID that is
    /// registered at runtime in step mode and looked up by the
    /// `WORKFLOW_USE_STEP` proxy in workflow mode.
    ///
    /// `fn_name` is the bare step name (e.g. `_anonymousStep0`).
    /// `parent_workflow_name` is the enclosing workflow function's name
    /// (empty if there is no enclosing workflow). When `parent_workflow_name`
    /// is non-empty, the returned name is `parent/fn_name`; otherwise it is
    /// just `fn_name`. The mapping is recorded only when a prefix is added.
    ///
    /// If another step hoisted out of the same parent already uses `fn_name`
    /// (e.g. two block-scoped `const act = async () => { "use step" }`), the
    /// name gets a `~N` suffix via `claim_unique_step_name`.
    fn record_nested_step_name(
        &mut self,
        fn_name: &str,
        parent_workflow_name: &str,
        span: swc_core::common::Span,
    ) -> String {
        self.claim_nested_step_name(fn_name, parent_workflow_name, span)
            .1
    }

    /// Queue a nested step for hoisting in step mode. Its name is claimed now,
    /// at discovery, so that claims happen in the same order as in workflow
    /// mode (which claims while visiting). Claiming while hoisting instead
    /// would let a same-named object property step that is discovered later
    /// claim the name first, swapping which body gets which step ID.
    /// The stored name is the claimed local name (`fn_name` or `fn_name~N`).
    fn push_nested_step_function(
        &mut self,
        (fn_name, fn_expr, span, closure_vars, was_arrow, parent_name, references_lexical_this): (
            String,
            FnExpr,
            swc_core::common::Span,
            Vec<String>,
            bool,
            String,
            bool,
        ),
    ) {
        let (local_name, _) = self.claim_nested_step_name(&fn_name, &parent_name, span);
        self.nested_step_functions.push((
            local_name,
            fn_expr,
            span,
            closure_vars,
            was_arrow,
            parent_name,
            references_lexical_this,
        ));
    }

    /// The (span lo, span hi, namespaced step name) assigned to each step
    /// whose name may need a `~N` suffix, in claim order. Exposed for tests
    /// that check both transform modes assign the same names.
    #[doc(hidden)]
    pub fn step_name_assignments(&self) -> &[(u32, u32, String)] {
        &self.step_name_assignments
    }

    /// Like `record_nested_step_name`, but also returns the unique local name
    /// (`fn_name`, or `fn_name~N` on a collision).
    fn claim_nested_step_name(
        &mut self,
        fn_name: &str,
        parent_workflow_name: &str,
        span: swc_core::common::Span,
    ) -> (String, String) {
        let local_name = self.claim_step_name_at(parent_workflow_name, fn_name, span);
        let full = if parent_workflow_name.is_empty() {
            local_name.clone()
        } else {
            format!("{}/{}", parent_workflow_name, local_name)
        };
        self.nested_step_local_names.insert(fn_name.to_string());
        self.nested_step_full_names.insert(full.clone());
        self.step_name_assignments
            .push((span.lo.0, span.hi.0, full.clone()));
        (local_name, full)
    }

    /// Return `name`, or `name~N` for the smallest `N` that is neither claimed
    /// nor explicitly reserved under `scope`, and claim it. The unsuffixed
    /// source name itself may use its reservation; only generated suffixes
    /// skip reserved names.
    fn claim_unique_step_name(&mut self, scope: &str, name: &str) -> String {
        let qualify = |candidate: &str| {
            if scope.is_empty() {
                candidate.to_string()
            } else {
                format!("{}/{}", scope, candidate)
            }
        };
        let explicit_name = qualify(name);
        self.reserved_step_names.insert(explicit_name.clone());
        if !self.claimed_step_names.contains(&explicit_name) {
            self.claimed_step_names.insert(explicit_name);
            return name.to_string();
        }

        let mut counter = 1;
        loop {
            let candidate = format!("{}~{}", name, counter);
            let qualified = qualify(&candidate);
            if !self.claimed_step_names.contains(&qualified)
                && !self.reserved_step_names.contains(&qualified)
            {
                self.claimed_step_names.insert(qualified);
                return candidate;
            }
            counter += 1;
        }
    }

    /// Claim the name for the step at `span`. In workflow mode this is the name
    /// step mode assigns to the same span; otherwise (and for a span step mode
    /// didn't name) it is claimed via `claim_unique_step_name`.
    fn claim_step_name_at(
        &mut self,
        scope: &str,
        name: &str,
        span: swc_core::common::Span,
    ) -> String {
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

    /// Run step mode over a copy of `program`. Diagnostics from the copy are
    /// discarded; the real transform emits its own.
    fn step_mode_prepass(&self, program: &Program) -> Self {
        let mut program = program.clone();
        let mut step_mode = StepTransform::new(
            TransformMode::Step,
            self.filename.clone(),
            self.module_specifier.clone(),
        );
        let silent =
            swc_core::common::errors::Handler::with_emitter_writer(Box::new(std::io::sink()), None);
        HANDLER.set(&silent, || program.visit_mut_with(&mut step_mode));
        step_mode
    }

    /// Record the name step mode assigns to each step, so workflow mode can
    /// use the same names.
    fn step_names_from_step_mode(&self, program: &Program) -> HashMap<(u32, u32), String> {
        self.step_mode_prepass(program)
            .step_name_assignments
            .into_iter()
            .map(|(lo, hi, name)| ((lo, hi), name))
            .collect()
    }

    /// Collect every source-level nested-step name before assigning generated
    /// collision suffixes. The collector runs the normal discovery walk on a
    /// clone but skips program finalization; only its reservations are kept.
    fn step_name_reservations(&self, program: &Program) -> HashSet<String> {
        let mut program = program.clone();
        let mut collector = StepTransform::new(
            TransformMode::Step,
            self.filename.clone(),
            self.module_specifier.clone(),
        );
        let silent =
            swc_core::common::errors::Handler::with_emitter_writer(Box::new(std::io::sink()), None);
        HANDLER.set(&silent, || program.visit_mut_children_with(&mut collector));
        collector.reserved_step_names
    }

    /// Claim a unique naming key for an object property step. `parent_var_name`
    /// is the (possibly compound) variable path, e.g. `helpers` or `a/b`.
    fn claim_object_property_step_name(
        &mut self,
        parent_var_name: &str,
        prop_key: &str,
        span: swc_core::common::Span,
    ) -> String {
        let scope = match &self.current_workflow_function_name {
            Some(wf_name) => format!("{}/{}", wf_name, parent_var_name),
            None => parent_var_name.to_string(),
        };
        let claimed = self.claim_step_name_at(&scope, prop_key, span);
        self.step_name_assignments
            .push((span.lo.0, span.hi.0, format!("{}/{}", scope, claimed)));
        claimed
    }

    /// Return a module-level binding for a hoisted step (or step proxy), based
    /// on `base`, that is a valid JS identifier and doesn't redeclare another
    /// hoisted step or a module-level name. `~` (as in a `~N` step-name
    /// suffix) becomes `$` and any other character not allowed in an
    /// identifier becomes `_`, so distinct keys such as `act~1`, `act_1` and
    /// `act-1` may map to the same base; the `$N` suffix keeps them apart. A
    /// redeclared `var`/`function` would silently replace the earlier
    /// function, so the step registered under one ID would run another step's
    /// body.
    fn claim_hoisted_step_binding(&mut self, base: &str) -> String {
        let base = sanitize_ident_part(&base.replace('~', "$"));
        let mut binding = base.clone();
        let mut counter = 0;
        while self.declared_identifiers.contains(&binding)
            || self.hoisted_step_bindings.contains(&binding)
        {
            counter += 1;
            binding = format!("{}${}", base, counter);
        }
        self.hoisted_step_bindings.insert(binding.clone());
        binding
    }

    /// Hoisted binding for an object property step (e.g.
    /// `myWorkflow$helpers$act`), claimed on first use so that the object
    /// literal reference and the hoisted declaration agree.
    fn object_property_step_binding(
        &mut self,
        workflow_name: &str,
        parent_var_name: &str,
        prop_key: &str,
    ) -> String {
        let key = (
            workflow_name.to_string(),
            parent_var_name.to_string(),
            prop_key.to_string(),
        );
        if let Some(binding) = self.object_property_step_bindings.get(&key) {
            return binding.clone();
        }
        let safe_parent_name = parent_var_name.replace('/', "$");
        let base = if workflow_name.is_empty() {
            format!("{}${}", safe_parent_name, prop_key)
        } else {
            format!("{}${}${}", workflow_name, safe_parent_name, prop_key)
        };
        let binding = self.claim_hoisted_step_binding(&base);
        self.object_property_step_bindings
            .insert(key, binding.clone());
        binding
    }

    /// Whether a module-level declaration named `name` is a step. A name in
    /// `step_function_names` may instead belong only to a step nested in some
    /// function (e.g. a module-level `const act = 1` next to a workflow's
    /// nested step `act`), which must not turn the declaration into a step.
    fn is_module_level_step(&self, name: &str) -> bool {
        self.step_function_names.contains(name)
            && (!self.nested_step_local_names.contains(name)
                || self.module_level_step_names.contains(name))
    }

    fn insert_step_function_name(&mut self, name: String) {
        if self.in_module_level {
            self.module_level_step_names.insert(name.clone());
        }
        self.step_function_names.insert(name);
    }

    fn create_id(
        &self,
        fn_name: Option<&str>,
        span: swc_core::common::Span,
        is_workflow: bool,
    ) -> String {
        match fn_name {
            Some(name) if name.starts_with("__builtin") => {
                // Special case for __builtin functions: use only the function name.
                // These are internal SDK functions that are referenced by name in the
                // workflow VM runtime (packages/core/src/workflow.ts), so they need
                // stable, version-independent IDs.
                name.to_string()
            }
            Some(name) => {
                let prefix = if is_workflow { "workflow" } else { "step" };
                naming::format_name(prefix, &self.get_module_path(), name)
            }
            None => {
                let prefix = if is_workflow { "workflow" } else { "step" };
                naming::format_name(prefix, &self.get_module_path(), span.lo.0)
            }
        }
    }

    // Generate a unique identifier that doesn't conflict with existing declarations
    fn generate_unique_name(&self, base_name: &str) -> String {
        let mut name = base_name.to_string();
        let mut counter = 0;

        while self.declared_identifiers.contains(&name) {
            counter += 1;
            name = format!("{}${}", base_name, counter);
        }

        name
    }

    // Collect all declared identifiers in the module to avoid naming collisions
    /// Inspect a single `VarDeclarator` for serialization-related bindings:
    /// - `Symbol.for('workflow-serialize')` / `Symbol.for('workflow-deserialize')` assignments
    /// - CommonJS namespace require: `const serde_1 = require("...")`
    /// - CommonJS destructured require: `const { WORKFLOW_SERIALIZE } = require("...")`
    fn track_serialization_bindings(&mut self, declarator: &VarDeclarator) {
        let Some(init) = &declarator.init else {
            return;
        };

        // Track const declarations that assign Symbol.for('workflow-serialize') or
        // Symbol.for('workflow-deserialize')
        if let Pat::Ident(ident) = &declarator.name {
            if let Some(symbol_name) = self.extract_symbol_for_name(init)
                && (symbol_name == "workflow-serialize" || symbol_name == "workflow-deserialize") {
                    self.serialization_symbol_identifiers
                        .insert(ident.id.sym.to_string(), symbol_name);
                }
            // Track CommonJS namespace require: const serde_1 = require("...")
            if self.is_require_call(init) {
                self.require_namespace_identifiers
                    .insert(ident.id.sym.to_string());
            }
        }

        // Track CommonJS destructured require:
        // const { WORKFLOW_SERIALIZE, WORKFLOW_DESERIALIZE } = require("...")
        if let Pat::Object(obj_pat) = &declarator.name
            && self.is_require_call(init) {
                for prop in &obj_pat.props {
                    match prop {
                        ObjectPatProp::Assign(assign) => {
                            // const { WORKFLOW_SERIALIZE } = require("...")
                            let name = assign.key.sym.to_string();
                            if name == "WORKFLOW_SERIALIZE" {
                                self.serialization_symbol_identifiers
                                    .insert(name, "workflow-serialize".to_string());
                            } else if name == "WORKFLOW_DESERIALIZE" {
                                self.serialization_symbol_identifiers
                                    .insert(name, "workflow-deserialize".to_string());
                            }
                        }
                        ObjectPatProp::KeyValue(kv) => {
                            // const { WORKFLOW_SERIALIZE: ws } = require("...")
                            let key_name = match &kv.key {
                                PropName::Ident(id) => Some(id.sym.to_string()),
                                PropName::Str(s) => Some(s.value.to_string_lossy().to_string()),
                                _ => None,
                            };
                            if let Some(key) = key_name
                                && let Pat::Ident(local) = &*kv.value {
                                    let local_name = local.id.sym.to_string();
                                    if key == "WORKFLOW_SERIALIZE" {
                                        self.serialization_symbol_identifiers
                                            .insert(local_name, "workflow-serialize".to_string());
                                    } else if key == "WORKFLOW_DESERIALIZE" {
                                        self.serialization_symbol_identifiers
                                            .insert(local_name, "workflow-deserialize".to_string());
                                    }
                                }
                        }
                        ObjectPatProp::Rest(_) => {}
                    }
                }
            }
    }

    fn collect_declared_identifiers(&mut self, items: &[ModuleItem]) {
        for item in items {
            match item {
                ModuleItem::Stmt(Stmt::Decl(decl)) => match decl {
                    Decl::Fn(fn_decl) => {
                        self.declared_identifiers
                            .insert(fn_decl.ident.sym.to_string());
                    }
                    Decl::Var(var_decl) => {
                        for declarator in &var_decl.decls {
                            self.collect_idents_from_pat(&declarator.name);
                            self.track_serialization_bindings(declarator);
                        }
                    }
                    Decl::Class(class_decl) => {
                        self.declared_identifiers
                            .insert(class_decl.ident.sym.to_string());
                    }
                    _ => {}
                },
                ModuleItem::ModuleDecl(module_decl) => match module_decl {
                    ModuleDecl::ExportDecl(export_decl) => match &export_decl.decl {
                        Decl::Fn(fn_decl) => {
                            self.declared_identifiers
                                .insert(fn_decl.ident.sym.to_string());
                        }
                        Decl::Var(var_decl) => {
                            for declarator in &var_decl.decls {
                                self.collect_idents_from_pat(&declarator.name);
                                self.track_serialization_bindings(declarator);
                            }
                        }
                        Decl::Class(class_decl) => {
                            self.declared_identifiers
                                .insert(class_decl.ident.sym.to_string());
                        }
                        _ => {}
                    },
                    ModuleDecl::ExportDefaultDecl(default_decl) => match &default_decl.decl {
                        DefaultDecl::Fn(fn_expr) => {
                            if let Some(ident) = &fn_expr.ident {
                                self.declared_identifiers.insert(ident.sym.to_string());
                            }
                        }
                        DefaultDecl::Class(class_expr) => {
                            if let Some(ident) = &class_expr.ident {
                                self.declared_identifiers.insert(ident.sym.to_string());
                            }
                        }
                        _ => {}
                    },
                    ModuleDecl::Import(import_decl) => {
                        for specifier in &import_decl.specifiers {
                            match specifier {
                                ImportSpecifier::Named(named) => {
                                    let local_name = named.local.sym.to_string();
                                    self.declared_identifiers.insert(local_name.clone());

                                    // Track imports of WORKFLOW_SERIALIZE and WORKFLOW_DESERIALIZE
                                    // These can be imported from '@workflow/serde' or re-exported
                                    let imported_name = named
                                        .imported
                                        .as_ref()
                                        .map(|i| match i {
                                            ModuleExportName::Ident(id) => id.sym.to_string(),
                                            ModuleExportName::Str(s) => {
                                                s.value.to_string_lossy().to_string()
                                            }
                                        })
                                        .unwrap_or_else(|| local_name.clone());

                                    if imported_name == "WORKFLOW_SERIALIZE" {
                                        self.serialization_symbol_identifiers
                                            .insert(local_name, "workflow-serialize".to_string());
                                    } else if imported_name == "WORKFLOW_DESERIALIZE" {
                                        self.serialization_symbol_identifiers
                                            .insert(local_name, "workflow-deserialize".to_string());
                                    }
                                }
                                ImportSpecifier::Default(default) => {
                                    self.declared_identifiers
                                        .insert(default.local.sym.to_string());
                                }
                                ImportSpecifier::Namespace(namespace) => {
                                    self.declared_identifiers
                                        .insert(namespace.local.sym.to_string());
                                }
                            }
                        }
                    }
                    _ => {}
                },
                _ => {}
            }
        }
    }

    // Helper to collect identifiers from patterns (for destructuring, etc.)
    fn collect_idents_from_pat(&mut self, pat: &Pat) {
        match pat {
            Pat::Ident(ident) => {
                self.declared_identifiers.insert(ident.id.sym.to_string());
            }
            Pat::Array(array_pat) => {
                for elem in array_pat.elems.iter().flatten() {
                    self.collect_idents_from_pat(elem);
                }
            }
            Pat::Object(obj_pat) => {
                for prop in &obj_pat.props {
                    match prop {
                        ObjectPatProp::KeyValue(kv) => {
                            self.collect_idents_from_pat(&kv.value);
                        }
                        ObjectPatProp::Assign(assign) => {
                            self.declared_identifiers.insert(assign.key.sym.to_string());
                        }
                        ObjectPatProp::Rest(rest) => {
                            self.collect_idents_from_pat(&rest.arg);
                        }
                    }
                }
            }
            Pat::Rest(rest_pat) => {
                self.collect_idents_from_pat(&rest_pat.arg);
            }
            Pat::Assign(assign_pat) => {
                self.collect_idents_from_pat(&assign_pat.left);
            }
            _ => {}
        }
    }

    // Create an identifier for an object property step function
    // Used for functions defined as object properties, e.g., tool({ execute: async () => {...} })
    fn create_object_property_id(
        &self,
        parent_var_name: &str,
        prop_name: &str,
        is_workflow: bool,
        workflow_name: Option<&str>,
    ) -> String {
        let fn_name = if let Some(wf_name) = workflow_name {
            format!("{}/{}/{}", wf_name, parent_var_name, prop_name)
        } else {
            format!("{}/{}", parent_var_name, prop_name)
        };
        let prefix = if is_workflow { "workflow" } else { "step" };
        naming::format_name(prefix, &self.get_module_path(), &fn_name)
    }

    fn record_object_property_step_metadata(&mut self, parent_var_name: &str, prop_key: &str) {
        let step_id = self.create_object_property_id(
            parent_var_name,
            prop_key,
            false,
            self.current_workflow_function_name.as_deref(),
        );
        if self.object_property_workflow_conversions.iter().any(
            |(parent, prop, existing_step_id)| {
                parent == parent_var_name && prop == prop_key && existing_step_id == &step_id
            },
        ) {
            return;
        }
        self.object_property_workflow_conversions.push((
            parent_var_name.to_string(),
            prop_key.to_string(),
            step_id,
        ));
    }

    // Process object properties for step functions
    fn process_object_properties_for_step_functions(
        &mut self,
        obj_lit: &mut ObjectLit,
        parent_var_name: &str,
    ) {
        for prop in &mut obj_lit.props {
            if let PropOrSpread::Prop(boxed_prop) = prop {
                match &mut **boxed_prop {
                    Prop::KeyValue(kv_prop) => {
                        // Get the property key first
                        let prop_key = match &kv_prop.key {
                            PropName::Ident(ident) => ident.sym.to_string(),
                            PropName::Str(s) => s.value.to_string_lossy().to_string(),
                            _ => continue, // Skip complex keys
                        };

                        // Check if we should transform this property
                        let should_transform = match &*kv_prop.value {
                            Expr::Arrow(arrow_expr) => {
                                self.has_use_step_directive_arrow(&arrow_expr.body)
                            }
                            Expr::Fn(fn_expr) => {
                                self.has_use_step_directive(&fn_expr.function.body)
                            }
                            _ => false,
                        };

                        if should_transform {
                            if matches!(self.mode, TransformMode::Detect) {
                                self.record_object_property_step_metadata(
                                    parent_var_name,
                                    &prop_key,
                                );
                                continue;
                            }

                            // Disambiguate from a same-named step property in another block scope
                            let prop_key = self.claim_object_property_step_name(
                                parent_var_name,
                                &prop_key,
                                swc_core::common::Spanned::span(&*kv_prop.value),
                            );

                            // Process the transformation
                            match &mut *kv_prop.value {
                                Expr::Arrow(arrow_expr) => {
                                    // Remove the directive first
                                    self.remove_use_step_directive_arrow(&mut arrow_expr.body);

                                    // Convert arrow to function expression for hoisting
                                    // (preserves `this` binding when called with .call()/.apply())
                                    let fn_from_arrow = FnExpr {
                                        ident: None,
                                        function: Box::new(Function {
                                            this_param: None,
                                            params: arrow_expr
                                                .params
                                                .iter()
                                                .map(|pat| Param {
                                                    span: DUMMY_SP,
                                                    decorators: vec![],
                                                    pat: pat.clone(),
                                                })
                                                .collect(),
                                            decorators: vec![],
                                            span: arrow_expr.span,
                                            ctxt: SyntaxContext::empty(),
                                            body: Some(match &*arrow_expr.body {
                                                arrow_block!(block) => block.clone(),
                                                ArrowBody::Expr(expr) => fn_body(
                                                    DUMMY_SP,
                                                    SyntaxContext::empty(),
                                                    vec![Stmt::Return(ReturnStmt {
                                                        span: DUMMY_SP,
                                                        arg: Some(expr.clone()),
                                                    })],
                                                ),
                                            }),
                                            is_generator: arrow_expr.is_generator,
                                            is_async: arrow_expr.is_async,
                                            type_params: None,
                                            return_type: arrow_expr.return_type.clone(),
                                        }),
                                    };

                                    let span = arrow_expr.span;

                                    // Track this as an object property step function (after
                                    // removing directive)
                                    self.object_property_step_functions.push((
                                        parent_var_name.to_string(),
                                        prop_key.clone(),
                                        fn_from_arrow,
                                        span,
                                        self.current_workflow_function_name
                                            .clone()
                                            .unwrap_or_default(),
                                        true, // was_arrow
                                    ));

                                    let _ = arrow_expr; // Drop the mutable reference

                                    self.apply_object_property_transformation(
                                        kv_prop,
                                        parent_var_name,
                                        &prop_key,
                                        span,
                                    );
                                }
                                Expr::Fn(fn_expr) => {
                                    // Remove the directive first
                                    self.remove_use_step_directive(&mut fn_expr.function.body);

                                    let span = fn_expr.function.span;

                                    // Track this as an object property step function (after
                                    // removing directive) Keep as FnExpr to preserve `this` binding
                                    self.object_property_step_functions.push((
                                        parent_var_name.to_string(),
                                        prop_key.clone(),
                                        fn_expr.clone(),
                                        span,
                                        self.current_workflow_function_name
                                            .clone()
                                            .unwrap_or_default(),
                                        false, // was_arrow
                                    ));

                                    let _ = fn_expr; // Drop the mutable reference

                                    self.apply_object_property_transformation(
                                        kv_prop,
                                        parent_var_name,
                                        &prop_key,
                                        span,
                                    );
                                }
                                _ => {}
                            }
                        } else {
                            // Not a direct step function - check for nested objects or call
                            // expressions
                            match &mut *kv_prop.value {
                                Expr::Object(nested_obj) => {
                                    // Recursively process nested objects with compound path
                                    let compound_path = format!("{}/{}", parent_var_name, prop_key);
                                    self.process_object_properties_for_step_functions(
                                        nested_obj,
                                        &compound_path,
                                    );
                                }
                                Expr::Call(call_expr) => {
                                    // Check arguments for object literals containing step functions
                                    for arg in &mut call_expr.args {
                                        if let Expr::Object(nested_obj) = &mut *arg.expr {
                                            let compound_path =
                                                format!("{}/{}", parent_var_name, prop_key);
                                            self.process_object_properties_for_step_functions(
                                                nested_obj,
                                                &compound_path,
                                            );
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    Prop::Method(method_prop) => {
                        // Handle object methods like: execute() { "use step"; ... }
                        let prop_key = match &method_prop.key {
                            PropName::Ident(ident) => ident.sym.to_string(),
                            PropName::Str(s) => s.value.to_string_lossy().to_string(),
                            _ => continue, // Skip complex keys
                        };

                        if self.has_use_step_directive(&method_prop.function.body) {
                            if matches!(self.mode, TransformMode::Detect) {
                                self.record_object_property_step_metadata(
                                    parent_var_name,
                                    &prop_key,
                                );
                                continue;
                            }

                            // Disambiguate from a same-named step property in another block scope
                            let prop_key = self.claim_object_property_step_name(
                                parent_var_name,
                                &prop_key,
                                method_prop.function.span,
                            );

                            // Remove the directive first
                            self.remove_use_step_directive(&mut method_prop.function.body);

                            // Convert method to function expression for hoisting
                            // (preserves `this` binding when called with .call()/.apply())
                            let fn_from_method = FnExpr {
                                ident: None,
                                function: method_prop.function.clone(),
                            };

                            let span = method_prop.function.span;

                            // Track this as an object property step function
                            self.object_property_step_functions.push((
                                parent_var_name.to_string(),
                                prop_key.clone(),
                                fn_from_method,
                                span,
                                self.current_workflow_function_name
                                    .clone()
                                    .unwrap_or_default(),
                                false, // was_arrow (methods are not arrows)
                            ));

                            // Now handle the transformation based on mode
                            match self.mode {
                                TransformMode::Step => {
                                    // Replace method with key-value property referencing the
                                    // hoisted variable so the stepId property is accessible on the
                                    // same function object.
                                    self.remove_use_step_directive(&mut method_prop.function.body);
                                    let workflow_name = self
                                        .current_workflow_function_name
                                        .clone()
                                        .unwrap_or_default();
                                    let hoist_var_name = self.object_property_step_binding(
                                        &workflow_name,
                                        parent_var_name,
                                        &prop_key,
                                    );
                                    let step_id = self.create_object_property_id(
                                        parent_var_name,
                                        &prop_key,
                                        false,
                                        self.current_workflow_function_name.as_deref(),
                                    );
                                    // Replace the method with a key-value property referencing the
                                    // hoisted function
                                    **boxed_prop = Prop::KeyValue(KeyValueProp {
                                        key: method_prop.key.clone(),
                                        value: Box::new(Expr::Ident(Ident::new(
                                            hoist_var_name.into(),
                                            DUMMY_SP,
                                            SyntaxContext::empty(),
                                        ))),
                                    });
                                    self.object_property_workflow_conversions.push((
                                        parent_var_name.to_string(),
                                        prop_key,
                                        step_id,
                                    ));
                                }
                                TransformMode::Workflow => {
                                    // In workflow mode, convert method to key-value property with
                                    // initializer call
                                    let step_id = self.create_object_property_id(
                                        parent_var_name,
                                        &prop_key,
                                        false,
                                        self.current_workflow_function_name.as_deref(),
                                    );
                                    **boxed_prop = Prop::KeyValue(KeyValueProp {
                                        key: method_prop.key.clone(),
                                        value: Box::new(self.create_step_initializer(&step_id)),
                                    });
                                    self.object_property_workflow_conversions.push((
                                        parent_var_name.to_string(),
                                        prop_key,
                                        step_id,
                                    ));
                                }
                                TransformMode::Detect => {}
                            }
                        }
                    }
                    Prop::Getter(getter_prop) => {
                        // Handle object getters like: get bar() { "use step"; ... }
                        let prop_key = match &getter_prop.key {
                            PropName::Ident(ident) => ident.sym.to_string(),
                            PropName::Str(s) => s.value.to_string_lossy().to_string(),
                            _ => continue, // Skip complex keys
                        };

                        let has_step = self.has_use_step_directive(getter_body(getter_prop));
                        let has_workflow =
                            self.has_use_workflow_directive(getter_body(getter_prop));

                        if has_workflow {
                            HANDLER.with(|handler| {
                                handler
                                    .struct_span_err(
                                        getter_prop.span,
                                        "Getters cannot be marked with \"use workflow\". Only \
                                         static methods, functions, and object methods are \
                                         supported.",
                                    )
                                    .emit()
                            });
                        } else if has_step {
                            if matches!(self.mode, TransformMode::Detect) {
                                self.record_object_property_step_metadata(
                                    parent_var_name,
                                    &prop_key,
                                );
                                continue;
                            }

                            // Disambiguate from a same-named step property in another block scope
                            let prop_key = self.claim_object_property_step_name(
                                parent_var_name,
                                &prop_key,
                                getter_prop.span,
                            );

                            // Getters don't need async validation (they can't be async
                            // syntactically)

                            // Remove the directive from the getter body
                            let mut body_as_option = getter_body(getter_prop).clone();
                            self.remove_use_step_directive(&mut body_as_option);

                            let span = getter_prop.span;

                            // Create an async function expression wrapping the getter body
                            // for hoisting and step registration
                            let fn_from_getter = FnExpr {
                                ident: None,
                                function: Box::new(Function {
                                    this_param: None,
                                    params: vec![],
                                    decorators: vec![],
                                    span: DUMMY_SP,
                                    ctxt: SyntaxContext::empty(),
                                    body: body_as_option.clone(),
                                    is_generator: false,
                                    is_async: true,
                                    type_params: None,
                                    return_type: None,
                                }),
                            };

                            // Track as object property step function for hoisting
                            self.object_property_step_functions.push((
                                parent_var_name.to_string(),
                                prop_key.clone(),
                                fn_from_getter,
                                span,
                                self.current_workflow_function_name
                                    .clone()
                                    .unwrap_or_default(),
                                false, // was_arrow (getters are not arrows)
                            ));

                            match self.mode {
                                TransformMode::Step => {
                                    // Strip directive from original getter, keep the getter in
                                    // place
                                    *getter_body_mut(getter_prop) = body_as_option;

                                    // Track for metadata
                                    let step_id = self.create_object_property_id(
                                        parent_var_name,
                                        &prop_key,
                                        false,
                                        self.current_workflow_function_name.as_deref(),
                                    );
                                    self.object_property_workflow_conversions.push((
                                        parent_var_name.to_string(),
                                        prop_key,
                                        step_id,
                                    ));
                                }
                                TransformMode::Workflow => {
                                    // Replace getter body with a call to the hoisted step proxy
                                    let step_id = self.create_object_property_id(
                                        parent_var_name,
                                        &prop_key,
                                        false,
                                        self.current_workflow_function_name.as_deref(),
                                    );

                                    let parent_part = parent_var_name.replace('/', "_");
                                    let base = match &self.current_workflow_function_name {
                                        Some(workflow_name) => format!(
                                            "__step_{}${}${}",
                                            workflow_name, parent_part, prop_key
                                        ),
                                        None => format!("__step_{}${}", parent_part, prop_key),
                                    };
                                    let var_name = self.claim_hoisted_step_binding(&base);

                                    // Track for hoisting
                                    self.getter_workflow_proxy_hoists
                                        .push((var_name.clone(), step_id.clone()));

                                    // Replace getter body: return __step_var();
                                    *getter_body_mut(getter_prop) = Some(fn_body(
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                        vec![Stmt::Return(ReturnStmt {
                                            span: DUMMY_SP,
                                            arg: Some(Box::new(Expr::Call(CallExpr {
                                                span: DUMMY_SP,
                                                ctxt: SyntaxContext::empty(),
                                                callee: Callee::Expr(Box::new(Expr::Ident(
                                                    Ident::new(
                                                        var_name.into(),
                                                        DUMMY_SP,
                                                        SyntaxContext::empty(),
                                                    ),
                                                ))),
                                                args: vec![],
                                                type_args: None,
                                            }))),
                                        })],
                                    ));

                                    self.object_property_workflow_conversions.push((
                                        parent_var_name.to_string(),
                                        prop_key,
                                        step_id,
                                    ));
                                }
                                TransformMode::Detect => {}
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    // Helper to apply transformation to object property based on mode
    fn apply_object_property_transformation(
        &mut self,
        kv_prop: &mut KeyValueProp,
        parent_var_name: &str,
        prop_key: &str,
        _span: swc_core::common::Span,
    ) {
        match self.mode {
            TransformMode::Step => {
                // Replace with reference to hoisted variable so the stepId
                // property is accessible on the same function object.
                let workflow_name = self
                    .current_workflow_function_name
                    .clone()
                    .unwrap_or_default();
                let hoist_var_name =
                    self.object_property_step_binding(&workflow_name, parent_var_name, prop_key);
                *kv_prop.value = Expr::Ident(Ident::new(
                    hoist_var_name.into(),
                    DUMMY_SP,
                    SyntaxContext::empty(),
                ));
                // Track for metadata generation
                self.record_object_property_step_metadata(parent_var_name, prop_key);
            }
            TransformMode::Workflow => {
                let step_id = self.create_object_property_id(
                    parent_var_name,
                    prop_key,
                    false,
                    self.current_workflow_function_name.as_deref(),
                );
                // Replace with initializer call
                *kv_prop.value = self.create_step_initializer(&step_id);
                self.record_object_property_step_metadata(parent_var_name, prop_key);
            }
            TransformMode::Detect => {
                self.record_object_property_step_metadata(parent_var_name, prop_key);
            }
        }
    }

    // Helper function to convert parameter patterns to expressions
    fn pat_to_expr(&self, pat: &Pat) -> Expr {
        match pat {
            Pat::Ident(ident) => Expr::Ident(Ident::new(
                ident.id.sym.clone(),
                DUMMY_SP,
                SyntaxContext::empty(),
            )),
            Pat::Object(obj_pat) => {
                // Reconstruct object from destructured bindings
                let props = obj_pat
                    .props
                    .iter()
                    .filter_map(|prop| {
                        match prop {
                            ObjectPatProp::KeyValue(kv) => {
                                let key = match &kv.key {
                                    PropName::Ident(ident) => {
                                        PropName::Ident(IdentName::new(ident.sym.clone(), DUMMY_SP))
                                    }
                                    PropName::Str(s) => PropName::Str(Str {
                                        span: DUMMY_SP,
                                        value: s.value.clone(),
                                        raw: None,
                                    }),
                                    PropName::Num(n) => PropName::Num(Number {
                                        span: DUMMY_SP,
                                        value: n.value,
                                        raw: None,
                                    }),
                                    PropName::BigInt(bi) => PropName::BigInt(BigInt {
                                        span: DUMMY_SP,
                                        value: bi.value.clone(),
                                        raw: None,
                                    }),
                                    PropName::Computed(_computed) => {
                                        // For computed properties, we need to handle differently
                                        // For now, skip them
                                        return None;
                                    }
                                };

                                Some(PropOrSpread::Prop(Box::new(Prop::KeyValue(KeyValueProp {
                                    key,
                                    value: Box::new(self.pat_to_expr(&kv.value)),
                                }))))
                            }
                            ObjectPatProp::Assign(assign) => {
                                // Shorthand property like {a} in {a, b}
                                Some(PropOrSpread::Prop(Box::new(Prop::Shorthand(Ident::new(
                                    assign.key.sym.clone(),
                                    DUMMY_SP,
                                    SyntaxContext::empty(),
                                )))))
                            }
                            ObjectPatProp::Rest(rest) => {
                                // Handle rest pattern like {...rest}
                                Some(PropOrSpread::Spread(SpreadElement {
                                    dot3_token: DUMMY_SP,
                                    expr: Box::new(self.pat_to_expr(&rest.arg)),
                                }))
                            }
                        }
                    })
                    .collect();

                Expr::Object(ObjectLit {
                    span: DUMMY_SP,
                    props,
                })
            }
            Pat::Array(array_pat) => {
                // Reconstruct array from destructured bindings
                let elems = array_pat
                    .elems
                    .iter()
                    .map(|elem| {
                        elem.as_ref().map(|pat| ExprOrSpread {
                            spread: None,
                            expr: Box::new(self.pat_to_expr(pat)),
                        })
                    })
                    .collect();

                Expr::Array(ArrayLit {
                    span: DUMMY_SP,
                    elems,
                })
            }
            Pat::Rest(rest_pat) => {
                // For rest patterns in function parameters, just use the identifier
                self.pat_to_expr(&rest_pat.arg)
            }
            Pat::Assign(assign_pat) => {
                // For default parameters, use the left side identifier
                self.pat_to_expr(&assign_pat.left)
            }
            _ => {
                // For other patterns, fall back to null
                // This includes: Pat::Invalid, Pat::Expr
                Expr::Lit(Lit::Null(Null { span: DUMMY_SP }))
            }
        }
    }

    // Check if a function has the "use step" directive
    fn has_use_step_directive(&self, body: &Option<FnBody>) -> bool {
        if let Some(body) = body {
            let mut is_first_meaningful = true;

            for stmt in body.stmts.iter() {
                if let Stmt::Expr(ExprStmt {
                    expr,
                    span: stmt_span,
                    ..
                }) = stmt
                    && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr {
                        if value == "use step" {
                            if !is_first_meaningful {
                                emit_error(WorkflowErrorKind::MisplacedDirective {
                                    span: *stmt_span,
                                    directive: value.to_string_lossy().to_string(),
                                    location: DirectiveLocation::FunctionBody,
                                });
                            }
                            return true;
                        } else if detect_similar_strings(
                            value.to_string_lossy().as_ref(),
                            "use step",
                        ) {
                            emit_error(WorkflowErrorKind::MisspelledDirective {
                                span: *stmt_span,
                                directive: value.to_string_lossy().to_string(),
                                expected: "use step",
                            });
                        }
                    }
                // Any non-directive statement means directives can't come after
                is_first_meaningful = false;
            }

            // Check for directive inside TypeScript `using` transformation pattern
            if let Some(try_block) = get_try_block_from_using_pattern(&body.stmts) {
                if get_directive_from_block(try_block, "use step") {
                    return true;
                }
                // Also check for misspellings inside the using pattern's try block
                if let Some((str_lit, span)) = get_first_string_literal_from_block(try_block) {
                    let value = str_lit.value.to_string_lossy().to_string();
                    if detect_similar_strings(&value, "use step") {
                        emit_error(WorkflowErrorKind::MisspelledDirective {
                            span,
                            directive: value,
                            expected: "use step",
                        });
                    }
                }
            }

            false
        } else {
            false
        }
    }

    // Check if a function has the "use workflow" directive
    fn has_use_workflow_directive(&self, body: &Option<FnBody>) -> bool {
        if let Some(body) = body {
            let mut is_first_meaningful = true;

            for stmt in body.stmts.iter() {
                if let Stmt::Expr(ExprStmt {
                    expr,
                    span: stmt_span,
                    ..
                }) = stmt
                    && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr {
                        tracing::trace!("directive candidate: {:?}", value);
                        if value == "use workflow" {
                            if !is_first_meaningful {
                                emit_error(WorkflowErrorKind::MisplacedDirective {
                                    span: *stmt_span,
                                    directive: value.to_string_lossy().to_string(),
                                    location: DirectiveLocation::FunctionBody,
                                });
                            }
                            return true;
                        } else if detect_similar_strings(
                            value.to_string_lossy().as_ref(),
                            "use workflow",
                        ) {
                            emit_error(WorkflowErrorKind::MisspelledDirective {
                                span: *stmt_span,
                                directive: value.to_string_lossy().to_string(),
                                expected: "use workflow",
                            });
                        }
                    }
                // Any non-directive statement means directives can't come after
                is_first_meaningful = false;
            }

            // Check for directive inside TypeScript `using` transformation pattern
            if let Some(try_block) = get_try_block_from_using_pattern(&body.stmts) {
                if get_directive_from_block(try_block, "use workflow") {
                    return true;
                }
                // Also check for misspellings inside the using pattern's try block
                if let Some((str_lit, span)) = get_first_string_literal_from_block(try_block) {
                    let value = str_lit.value.to_string_lossy().to_string();
                    if detect_similar_strings(&value, "use workflow") {
                        emit_error(WorkflowErrorKind::MisspelledDirective {
                            span,
                            directive: value,
                            expected: "use workflow",
                        });
                    }
                }
            }

            false
        } else {
            false
        }
    }

    // Check if the module has a top-level "use step" directive
    fn check_module_directive(&mut self, items: &[ModuleItem]) -> bool {
        let mut found_directive = false;
        let mut is_first_meaningful = true;

        for item in items {
            match item {
                ModuleItem::Stmt(Stmt::Expr(ExprStmt { expr, span, .. })) => {
                    if let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr {
                        if value == "use step" {
                            if !is_first_meaningful {
                                emit_error(WorkflowErrorKind::MisplacedDirective {
                                    span: *span,
                                    directive: value.to_string_lossy().to_string(),
                                    location: DirectiveLocation::Module,
                                });
                            } else {
                                found_directive = true;
                                // Don't break - continue checking for other directives
                            }
                        } else if value == "use workflow" {
                            // Can't have both directives
                            if found_directive {
                                emit_error(WorkflowErrorKind::MisplacedDirective {
                                    span: *span,
                                    directive: value.to_string_lossy().to_string(),
                                    location: DirectiveLocation::Module,
                                });
                            }
                        } else if detect_similar_strings(
                            value.to_string_lossy().as_ref(),
                            "use step",
                        ) {
                            emit_error(WorkflowErrorKind::MisspelledDirective {
                                span: *span,
                                directive: value.to_string_lossy().to_string(),
                                expected: "use step",
                            });
                        }
                    }
                    // Any non-directive expression statement means directives can't come after
                    if !found_directive {
                        is_first_meaningful = false;
                    }
                }
                ModuleItem::ModuleDecl(ModuleDecl::Import(_)) => {
                    // Imports after directive are not allowed
                    if found_directive {
                        // This is okay - imports can come after directives
                    } else {
                        // But directives can't come after imports
                        is_first_meaningful = false;
                    }
                }
                _ => {
                    // Any other module item means directives can't come after
                    is_first_meaningful = false;
                }
            }
        }

        found_directive
    }

    // Check if the module has a top-level "use workflow" directive
    fn check_module_workflow_directive(&mut self, items: &[ModuleItem]) -> bool {
        let mut found_directive = false;
        let mut is_first_meaningful = true;

        for item in items {
            match item {
                ModuleItem::Stmt(Stmt::Expr(ExprStmt { expr, span, .. })) => {
                    if let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr {
                        if value == "use workflow" {
                            if !is_first_meaningful {
                                emit_error(WorkflowErrorKind::MisplacedDirective {
                                    span: *span,
                                    directive: value.to_string_lossy().to_string(),
                                    location: DirectiveLocation::Module,
                                });
                            } else {
                                found_directive = true;
                                // Don't break - continue checking for other directives
                            }
                        } else if value == "use step" {
                            // Can't have both directives
                            if found_directive {
                                emit_error(WorkflowErrorKind::MisplacedDirective {
                                    span: *span,
                                    directive: value.to_string_lossy().to_string(),
                                    location: DirectiveLocation::Module,
                                });
                            }
                        } else if detect_similar_strings(
                            value.to_string_lossy().as_ref(),
                            "use workflow",
                        ) {
                            emit_error(WorkflowErrorKind::MisspelledDirective {
                                span: *span,
                                directive: value.to_string_lossy().to_string(),
                                expected: "use workflow",
                            });
                        }
                    }
                    // Any non-directive expression statement means directives can't come after
                    if !found_directive {
                        is_first_meaningful = false;
                    }
                }
                ModuleItem::ModuleDecl(ModuleDecl::Import(_)) => {
                    // Imports after directive are not allowed
                    if found_directive {
                        // This is okay - imports can come after directives
                    } else {
                        // But directives can't come after imports
                        is_first_meaningful = false;
                    }
                }
                _ => {
                    // Any other module item means directives can't come after
                    is_first_meaningful = false;
                }
            }
        }

        found_directive
    }

    // Remove "use step" directive from function body
    fn remove_use_step_directive(&self, body: &mut Option<FnBody>) {
        if let Some(body) = body
            && !body.stmts.is_empty() {
                // First try to remove from the top level
                if let Stmt::Expr(ExprStmt { expr, .. }) = &body.stmts[0]
                    && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr
                        && value == "use step" {
                            body.stmts.remove(0);
                            return;
                        }
                // Also try to remove from inside the `using` pattern's try block
                remove_directive_from_using_pattern(&mut body.stmts, "use step");
            }
    }

    // Remove "use workflow" directive from function body
    fn remove_use_workflow_directive(&self, body: &mut Option<FnBody>) {
        if let Some(body) = body
            && !body.stmts.is_empty() {
                // First try to remove from the top level
                if let Stmt::Expr(ExprStmt { expr, .. }) = &body.stmts[0]
                    && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr
                        && value == "use workflow" {
                            body.stmts.remove(0);
                            return;
                        }
                // Also try to remove from inside the `using` pattern's try block
                remove_directive_from_using_pattern(&mut body.stmts, "use workflow");
            }
    }

    // Check if an arrow function has the "use step" directive
    fn has_use_step_directive_arrow(&self, body: &ArrowBody) -> bool {
        if let arrow_block!(body) = body {
            // Check for direct directive
            if let Some(first_stmt) = body.stmts.first()
                && let Stmt::Expr(ExprStmt { expr, .. }) = first_stmt
                    && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr {
                        return value == "use step";
                    }
            // Check for directive inside TypeScript `using` transformation pattern
            if let Some(try_block) = get_try_block_from_using_pattern(&body.stmts) {
                if get_directive_from_block(try_block, "use step") {
                    return true;
                }
                // Also check for misspellings inside the using pattern's try block
                if let Some((str_lit, span)) = get_first_string_literal_from_block(try_block) {
                    let value = str_lit.value.to_string_lossy().to_string();
                    if detect_similar_strings(&value, "use step") {
                        emit_error(WorkflowErrorKind::MisspelledDirective {
                            span,
                            directive: value,
                            expected: "use step",
                        });
                    }
                }
            }
        }
        false
    }

    // Check if an arrow function has the "use workflow" directive
    fn has_use_workflow_directive_arrow(&self, body: &ArrowBody) -> bool {
        if let arrow_block!(body) = body {
            // Check for direct directive
            if let Some(first_stmt) = body.stmts.first()
                && let Stmt::Expr(ExprStmt { expr, .. }) = first_stmt
                    && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr {
                        return value == "use workflow";
                    }
            // Check for directive inside TypeScript `using` transformation pattern
            if let Some(try_block) = get_try_block_from_using_pattern(&body.stmts) {
                if get_directive_from_block(try_block, "use workflow") {
                    return true;
                }
                // Also check for misspellings inside the using pattern's try block
                if let Some((str_lit, span)) = get_first_string_literal_from_block(try_block) {
                    let value = str_lit.value.to_string_lossy().to_string();
                    if detect_similar_strings(&value, "use workflow") {
                        emit_error(WorkflowErrorKind::MisspelledDirective {
                            span,
                            directive: value,
                            expected: "use workflow",
                        });
                    }
                }
            }
        }
        false
    }

    /// Extract the symbol name from a `Symbol.for('...')` expression
    /// Returns Some("workflow-serialize") or Some("workflow-deserialize") if it matches, None
    /// otherwise
    fn extract_symbol_for_name(&self, expr: &Expr) -> Option<String> {
        // Pattern: Symbol.for('...')
        if let Expr::Call(call) = expr
            && let Callee::Expr(callee) = &call.callee
                && let Expr::Member(member) = &**callee {
                    // Check: obj is `Symbol`
                    if let Expr::Ident(obj) = &*member.obj
                        && obj.sym.as_str() == "Symbol" {
                            // Check: prop is `for`
                            if let MemberProp::Ident(prop) = &member.prop
                                && prop.sym.as_str() == "for" {
                                    // Extract the first argument string
                                    if let Some(arg) = call.args.first()
                                        && let Expr::Lit(Lit::Str(s)) = &*arg.expr {
                                            return Some(s.value.to_string_lossy().to_string());
                                        }
                                }
                        }
                }
        None
    }

    /// Check if an expression is a `require('...')` or `require("...")` call.
    /// Returns true only when the callee is `require` with exactly one string literal argument.
    fn is_require_call(&self, expr: &Expr) -> bool {
        if let Expr::Call(call) = expr
            && let Callee::Expr(callee) = &call.callee
                && let Expr::Ident(ident) = &**callee
                    && ident.sym.as_str() == "require" && call.args.len() == 1 {
                        // Ensure the single argument is a string literal
                        if let Expr::Lit(Lit::Str(_)) = &*call.args[0].expr {
                            return true;
                        }
                    }
        false
    }

    /// Check if an expression represents a workflow serialization symbol.
    /// Supports multiple patterns:
    /// 1. Direct: `Symbol.for('workflow-serialize')` or `Symbol.for('workflow-deserialize')`
    /// 2. Identifier reference to an imported symbol: `WORKFLOW_SERIALIZE` (imported from
    ///    '@workflow/serde')
    /// 3. Identifier reference to a local const: `const MY_SYM = Symbol.for('workflow-serialize')`
    /// 4. Member expression on a require() namespace: `serde_1.WORKFLOW_SERIALIZE`
    fn is_workflow_serialization_symbol(&self, expr: &Expr, symbol_name: &str) -> bool {
        // Pattern 1: Direct Symbol.for('workflow-serialize') or Symbol.for('workflow-deserialize')
        if let Some(extracted_name) = self.extract_symbol_for_name(expr) {
            return extracted_name == symbol_name;
        }

        // Pattern 2 & 3: Identifier reference to a known serialization symbol
        if let Expr::Ident(ident) = expr
            && let Some(known_symbol) = self
                .serialization_symbol_identifiers
                .get(&ident.sym.to_string())
            {
                return known_symbol == symbol_name;
            }

        // Pattern 4: Member expression on a require() namespace binding
        // e.g., serde_1.WORKFLOW_SERIALIZE where serde_1 = require("@workflow/serde")
        if let Expr::Member(member) = expr
            && let Expr::Ident(obj) = &*member.obj
                && self
                    .require_namespace_identifiers
                    .contains(&obj.sym.to_string())
                    && let MemberProp::Ident(prop) = &member.prop {
                        let prop_name = prop.sym.as_str();
                        if prop_name == "WORKFLOW_SERIALIZE" {
                            return symbol_name == "workflow-serialize";
                        } else if prop_name == "WORKFLOW_DESERIALIZE" {
                            return symbol_name == "workflow-deserialize";
                        }
                    }

        false
    }

    /// Check if a class has custom serialization methods (both WORKFLOW_SERIALIZE and
    /// WORKFLOW_DESERIALIZE)
    fn has_custom_serialization_methods(&self, class: &Class) -> bool {
        let mut has_serialize = false;
        let mut has_deserialize = false;

        for member in &class.body {
            if let ClassMember::Method(method) = member
                && method.is_static {
                    // Check for computed property name with Symbol.for(...) or identifier reference
                    if let PropName::Computed(computed) = &method.key {
                        if self
                            .is_workflow_serialization_symbol(&computed.expr, "workflow-serialize")
                        {
                            has_serialize = true;
                        } else if self.is_workflow_serialization_symbol(
                            &computed.expr,
                            "workflow-deserialize",
                        ) {
                            has_deserialize = true;
                        }
                    }
                }
        }

        has_serialize && has_deserialize
    }

    /// Report that the class currently being visited uses `feature` but is
    /// declared inside a function. Emits at most one error per class (at the
    /// first offending member), and never in `Detect` mode, which generates
    /// no code.
    ///
    /// Returns `true` if the class is nested (regardless of whether an error
    /// was emitted), so callers can skip code generation.
    fn report_nested_class(&mut self, span: swc_core::common::Span, feature: &'static str) -> bool {
        if !self.current_class_is_nested {
            return false;
        }
        if !matches!(self.mode, TransformMode::Detect) {
            emit_error(WorkflowErrorKind::NestedClass { span, feature });
        }
        // Only report once per class.
        self.current_class_is_nested = false;
        true
    }

    /// Resolve the name used for a module-level class expression's step and
    /// class IDs.
    ///
    /// Prefers the binding the expression is assigned to (`Foo` in
    /// `var Foo = class _Foo {}`) over the expression's own identifier
    /// (`_Foo`), which is only in scope inside the class body. When neither
    /// exists (`foo(class { ... })`) a deterministic `AnonymousClass<N>` name
    /// is generated, counting only anonymous classes that have something to
    /// register so unrelated anonymous classes do not shift the numbering.
    /// Returns `None` for an anonymous class with nothing to register.
    ///
    /// Generated names are positional: adding another such class earlier in
    /// the module renumbers the ones after it, and with them their step IDs.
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

    /// The static name of a member access (`obj.name` or `obj["name"]`), if any.
    fn member_prop_name(prop: &MemberProp) -> Option<String> {
        match prop {
            MemberProp::Ident(ident) => Some(ident.sym.to_string()),
            MemberProp::Computed(computed) => match &*computed.expr {
                Expr::Lit(Lit::Str(s)) => Some(s.value.to_string_lossy().to_string()),
                _ => None,
            },
            MemberProp::PrivateName(_) => None,
        }
    }

    /// The static name of an object literal / class member key, if any.
    fn prop_name_string(key: &PropName) -> Option<String> {
        match key {
            PropName::Ident(ident) => Some(ident.sym.to_string()),
            PropName::Str(s) => Some(s.value.to_string_lossy().to_string()),
            _ => None,
        }
    }

    /// Returns the class expression a variable initializer ultimately
    /// evaluates to, looking through parentheses and chained assignments
    /// (`var A = (class {})`, `var A = exports.A = class {}`).
    fn class_expr_of_initializer(init: &Expr) -> Option<&ClassExpr> {
        match init {
            Expr::Class(class_expr) => Some(class_expr),
            Expr::Paren(paren) => Self::class_expr_of_initializer(&paren.expr),
            Expr::Assign(assign) if assign.op == AssignOp::Assign => {
                Self::class_expr_of_initializer(&assign.right)
            }
            _ => None,
        }
    }

    /// Returns `true` if the class has any methods with `"use step"` or `"use workflow"`
    /// directives, or has custom serialization methods (WORKFLOW_SERIALIZE/WORKFLOW_DESERIALIZE).
    /// Used to determine whether an anonymous default class export needs a binding name rewrite.
    fn class_needs_binding_rewrite(&self, class: &Class) -> bool {
        if self.has_custom_serialization_methods(class) {
            return true;
        }
        class.body.iter().any(|member| {
            if let ClassMember::Method(method) = member {
                return self.has_use_step_directive(&method.function.body)
                    || self.has_use_workflow_directive(&method.function.body);
            }
            false
        })
    }

    // Remove "use step" directive from arrow function body
    fn remove_use_step_directive_arrow(&self, body: &mut ArrowBody) {
        if let arrow_block!(body) = body
            && !body.stmts.is_empty() {
                // First try to remove from the top level
                if let Stmt::Expr(ExprStmt { expr, .. }) = &body.stmts[0]
                    && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr
                        && value == "use step" {
                            body.stmts.remove(0);
                            return;
                        }
                // Also try to remove from inside the `using` pattern's try block
                remove_directive_from_using_pattern(&mut body.stmts, "use step");
            }
    }

    // Remove "use workflow" directive from arrow function body
    fn remove_use_workflow_directive_arrow(&self, body: &mut ArrowBody) {
        if let arrow_block!(body) = body
            && !body.stmts.is_empty() {
                // First try to remove from the top level
                if let Stmt::Expr(ExprStmt { expr, .. }) = &body.stmts[0]
                    && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr
                        && value == "use workflow" {
                            body.stmts.remove(0);
                            return;
                        }
                // Also try to remove from inside the `using` pattern's try block
                remove_directive_from_using_pattern(&mut body.stmts, "use workflow");
            }
    }

    // Convert a FnExpr back to ArrowExpr (for hoisting arrow functions)
    fn convert_fn_expr_to_arrow(&self, fn_expr: &FnExpr) -> ArrowExpr {
        let body = if let Some(block) = &fn_expr.function.body {
            // Check if body is a single return statement - can be simplified to expression
            if block.stmts.len() == 1 {
                if let Stmt::Return(ret) = &block.stmts[0] {
                    if let Some(arg) = &ret.arg {
                        // Single return statement - use expression body
                        Box::new(ArrowBody::Expr(arg.clone()))
                    } else {
                        // return with no value - keep as block
                        Box::new(arrow_block!(block.clone()))
                    }
                } else {
                    Box::new(arrow_block!(block.clone()))
                }
            } else {
                Box::new(arrow_block!(block.clone()))
            }
        } else {
            Box::new(arrow_block!(fn_body(
                DUMMY_SP,
                SyntaxContext::empty(),
                vec![]
            )))
        };

        ArrowExpr {
            span: fn_expr.function.span,
            ctxt: SyntaxContext::empty(),
            params: fn_expr
                .function
                .params
                .iter()
                .map(|p| p.pat.clone())
                .collect(),
            body,
            is_async: fn_expr.function.is_async,
            is_generator: fn_expr.function.is_generator,
            type_params: fn_expr.function.type_params.clone(),
            return_type: fn_expr.function.return_type.clone(),
        }
    }

    // Create an inline class serialization registration statement.
    // Instead of importing registerSerializationClass from "workflow/internal/class-serialization",
    // we inline the registration logic as a self-contained IIFE that has zero module dependencies.
    // This is critical for 3rd-party packages that define serializable classes but don't depend
    // on the "workflow" package directly.
    //
    // Generates:
    //   (function(__wf_cls, __wf_id) {
    //     var __wf_sym = Symbol.for("workflow-class-registry");
    //     var __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
    //     __wf_reg.set(__wf_id, __wf_cls);
    //     Object.defineProperty(__wf_cls, "classId", { value: __wf_id, writable: false, enumerable:
    // false, configurable: false });   })(ClassName, "class//module_path//ClassName");
    /// Build the inline IIFE that registers a class for custom serialization.
    /// `class_ref` is the identifier used to reference the class; `class_name`
    /// is the logical class name used to derive the class ID.
    /// Registry key (a `Symbol.for` name) and the variable names used for the
    /// registry lookup emitted by `registry_lookup_stmt`.
    fn registry_lookup_stmt(sym_var: &str, reg_var: &str, key: &str, extra_vars: &[&str]) -> Stmt {
        // var <sym_var> = Symbol.for("<key>"),
        //     <reg_var> = globalThis[<sym_var>] || (globalThis[<sym_var>] = new Map())[, <extra>];
        let global_sym_access = || {
            Box::new(Expr::Member(MemberExpr {
                span: DUMMY_SP,
                obj: Self::ident_expr("globalThis"),
                prop: MemberProp::Computed(ComputedPropName {
                    span: DUMMY_SP,
                    expr: Self::ident_expr(sym_var),
                }),
            }))
        };
        let declarator = |name: &str, init: Option<Expr>| VarDeclarator {
            span: DUMMY_SP,
            name: Pat::Ident(BindingIdent {
                id: Self::ident(name),
                type_ann: None,
            }),
            init: init.map(Box::new),
            definite: false,
        };

        let sym_init = Expr::Call(CallExpr {
            span: DUMMY_SP,
            ctxt: SyntaxContext::empty(),
            callee: Callee::Expr(Self::member(Self::ident_expr("Symbol"), "for")),
            args: vec![ExprOrSpread {
                spread: None,
                expr: Self::str_lit(key),
            }],
            type_args: None,
        });

        let Expr::Member(assign_target) = *global_sym_access() else {
            unreachable!()
        };
        let reg_init = Expr::Bin(BinExpr {
            span: DUMMY_SP,
            op: BinaryOp::LogicalOr,
            left: global_sym_access(),
            right: Box::new(Expr::Paren(ParenExpr {
                span: DUMMY_SP,
                expr: Box::new(Expr::Assign(AssignExpr {
                    span: DUMMY_SP,
                    op: AssignOp::Assign,
                    left: AssignTarget::Simple(SimpleAssignTarget::Member(assign_target)),
                    right: Box::new(Expr::New(NewExpr {
                        span: DUMMY_SP,
                        ctxt: SyntaxContext::empty(),
                        callee: Self::ident_expr("Map"),
                        args: Some(vec![]),
                        type_args: None,
                    })),
                })),
            })),
        });

        let mut decls = vec![
            declarator(sym_var, Some(sym_init)),
            declarator(reg_var, Some(reg_init)),
        ];
        decls.extend(extra_vars.iter().map(|name| declarator(name, None)));

        Stmt::Decl(Decl::Var(Box::new(VarDecl {
            span: DUMMY_SP,
            ctxt: SyntaxContext::empty(),
            kind: VarDeclKind::Var,
            declare: false,
            decls,
        })))
    }

    /// `<reg_var>.set(key, value);`
    fn registry_set_stmt(reg_var: &str, key: Box<Expr>, value: Box<Expr>) -> Stmt {
        Stmt::Expr(ExprStmt {
            span: DUMMY_SP,
            expr: Box::new(Expr::Call(CallExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                callee: Callee::Expr(Self::member(Self::ident_expr(reg_var), "set")),
                args: vec![
                    ExprOrSpread {
                        spread: None,
                        expr: key,
                    },
                    ExprOrSpread {
                        spread: None,
                        expr: value,
                    },
                ],
                type_args: None,
            })),
        })
    }

    /// `Object.defineProperty(target, "prop", { <key>: <value>, ... })`
    fn define_property_stmt(
        target: Box<Expr>,
        prop: &str,
        descriptor: Vec<(&str, Box<Expr>)>,
    ) -> Stmt {
        Stmt::Expr(ExprStmt {
            span: DUMMY_SP,
            expr: Box::new(Expr::Call(CallExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                callee: Callee::Expr(Self::member(Self::ident_expr("Object"), "defineProperty")),
                args: vec![
                    ExprOrSpread {
                        spread: None,
                        expr: target,
                    },
                    ExprOrSpread {
                        spread: None,
                        expr: Self::str_lit(prop),
                    },
                    ExprOrSpread {
                        spread: None,
                        expr: Box::new(Expr::Object(ObjectLit {
                            span: DUMMY_SP,
                            props: descriptor
                                .into_iter()
                                .map(|(key, value)| {
                                    PropOrSpread::Prop(Box::new(Prop::KeyValue(KeyValueProp {
                                        key: PropName::Ident(IdentName::new(key.into(), DUMMY_SP)),
                                        value,
                                    })))
                                })
                                .collect(),
                        })),
                    },
                ],
                type_args: None,
            })),
        })
    }

    fn bool_lit(value: bool) -> Box<Expr> {
        Box::new(Expr::Lit(Lit::Bool(Bool {
            span: DUMMY_SP,
            value,
        })))
    }

    /// The statements that register a step function `fn_ref` under `step_id`
    /// in the registry held in `reg_var`, and stamp the function:
    ///
    /// ```js
    /// __wf_reg.set(<step_id>, <fn>);
    /// <fn>.stepId = <step_id>;
    /// Object.defineProperty(<fn>, "name", { value: "<fn_name>", configurable: true });
    /// ```
    ///
    /// The `name` definition preserves the original function name in stack
    /// traces even after bundler minification.
    fn step_registration_stmts(
        reg_var: &str,
        fn_ref: &Expr,
        step_id: &Expr,
        fn_name: &str,
    ) -> Vec<Stmt> {
        let boxed = |expr: &Expr| Box::new(expr.clone());
        vec![
            Self::registry_set_stmt(reg_var, boxed(step_id), boxed(fn_ref)),
            Self::assign_stmt(*Self::member(boxed(fn_ref), "stepId"), step_id.clone()),
            Self::define_property_stmt(
                boxed(fn_ref),
                "name",
                vec![
                    ("value", Self::str_lit(fn_name)),
                    ("configurable", Self::bool_lit(true)),
                ],
            ),
        ]
    }

    /// The statements that register a class `cls_ref` for custom
    /// serialization under `class_id` in the registry held in `reg_var`:
    ///
    /// ```js
    /// __wf_reg.set(<class_id>, <cls>);
    /// if (!Object.prototype.hasOwnProperty.call(<cls>, "classId")) {
    ///   Object.defineProperty(<cls>, "classId", { value: <class_id>, writable: false, enumerable: false, configurable: false });
    /// }
    /// ```
    ///
    /// The `hasOwnProperty` guard makes the `defineProperty` call idempotent.
    /// Some multi-pass bundler pipelines (observed with a Vite/Nitro SSR
    /// build re-running this transform over its own already-registered
    /// output for a dependency reached through more than one build stage)
    /// visit the same class object twice; since `defineProperty` marks
    /// `classId` non-configurable, a second, unguarded call would throw
    /// "Cannot redefine property: classId" and crash the bundle at module
    /// load. The registry `.set()` above stays unconditional: it is what
    /// makes {@link aliasSerializationClass}-style dual lookups work, and a
    /// repeated `.set()` under the same or a different id is harmless.
    fn class_registration_stmts(reg_var: &str, cls_ref: &Expr, class_id: &Expr) -> Vec<Stmt> {
        let boxed = |expr: &Expr| Box::new(expr.clone());
        let has_own_class_id = Expr::Call(CallExpr {
            span: DUMMY_SP,
            ctxt: SyntaxContext::empty(),
            callee: Callee::Expr(Self::member(
                Self::member(
                    Self::member(Self::ident_expr("Object"), "prototype"),
                    "hasOwnProperty",
                ),
                "call",
            )),
            args: vec![
                ExprOrSpread {
                    spread: None,
                    expr: boxed(cls_ref),
                },
                ExprOrSpread {
                    spread: None,
                    expr: Self::str_lit("classId"),
                },
            ],
            type_args: None,
        });
        vec![
            Self::registry_set_stmt(reg_var, boxed(class_id), boxed(cls_ref)),
            Stmt::If(IfStmt {
                span: DUMMY_SP,
                test: Box::new(Expr::Unary(UnaryExpr {
                    span: DUMMY_SP,
                    op: UnaryOp::Bang,
                    arg: Box::new(has_own_class_id),
                })),
                cons: Box::new(Self::define_property_stmt(
                    boxed(cls_ref),
                    "classId",
                    vec![
                        ("value", boxed(class_id)),
                        ("writable", Self::bool_lit(false)),
                        ("enumerable", Self::bool_lit(false)),
                        ("configurable", Self::bool_lit(false)),
                    ],
                )),
                alt: None,
            }),
        ]
    }

    /// `(function(<params>) { <body> })(<args>);`
    fn iife_stmt(params: &[&str], body: Vec<Stmt>, args: Vec<Expr>) -> Stmt {
        Stmt::Expr(ExprStmt {
            span: DUMMY_SP,
            expr: Box::new(Expr::Call(CallExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                callee: Callee::Expr(Box::new(Expr::Paren(ParenExpr {
                    span: DUMMY_SP,
                    expr: Box::new(Expr::Fn(FnExpr {
                        ident: None,
                        function: Box::new(Function {
                            this_param: None,
                            params: params
                                .iter()
                                .map(|name| Param {
                                    span: DUMMY_SP,
                                    decorators: vec![],
                                    pat: Pat::Ident(BindingIdent {
                                        id: Self::ident(name),
                                        type_ann: None,
                                    }),
                                })
                                .collect(),
                            decorators: vec![],
                            span: DUMMY_SP,
                            ctxt: SyntaxContext::empty(),
                            body: Some(fn_body(DUMMY_SP, SyntaxContext::empty(), body)),
                            is_generator: false,
                            is_async: false,
                            type_params: None,
                            return_type: None,
                        }),
                    })),
                }))),
                args: args
                    .into_iter()
                    .map(|expr| ExprOrSpread {
                        spread: None,
                        expr: Box::new(expr),
                    })
                    .collect(),
                type_args: None,
            })),
        })
    }

    fn class_id_for(&self, class_name: &str) -> String {
        naming::format_name("class", &self.get_module_path(), class_name)
    }

    /// Build the inline IIFE that registers a class for custom serialization.
    /// `class_ref` is the identifier used to reference the class; `class_name`
    /// is the logical class name used to derive the class ID.
    ///
    /// Generates:
    ///   (function(__wf_cls, __wf_id) {
    ///     var __wf_sym = Symbol.for("workflow-class-registry"),
    ///         __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
    ///     __wf_reg.set(__wf_id, __wf_cls);
    ///     Object.defineProperty(__wf_cls, "classId", { value: __wf_id, writable: false,
    /// enumerable: false, configurable: false });   })(ClassName, "class//module_path//ClassName");
    fn create_class_serialization_registration(&self, class_ref: &str, class_name: &str) -> Stmt {
        let mut body = vec![Self::registry_lookup_stmt(
            "__wf_sym",
            "__wf_reg",
            CLASS_REGISTRY_KEY,
            &[],
        )];
        body.extend(Self::class_registration_stmts(
            "__wf_reg",
            &Self::ident_expr("__wf_cls"),
            &Self::ident_expr("__wf_id"),
        ));
        Self::iife_stmt(
            &["__wf_cls", "__wf_id"],
            body,
            vec![
                *Self::ident_expr(class_ref),
                *Self::str_lit(&self.class_id_for(class_name)),
            ],
        )
    }

    // Create an inline step function registration statement (step mode).
    // Instead of importing registerStepFunction from "workflow/internal/private",
    // we inline the registration logic as a self-contained IIFE that has zero module dependencies.
    // This is critical for 3rd-party packages that define step functions but don't depend
    // on the "workflow" package directly.
    //
    // Generates:
    //   (function(__wf_fn, __wf_id) {
    //     var __wf_sym = Symbol.for("@workflow/core//registeredSteps"),
    //         __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
    //     __wf_reg.set(__wf_id, __wf_fn);
    //     __wf_fn.stepId = __wf_id;
    //     Object.defineProperty(__wf_fn, "name", { value: "fnName", configurable: true });
    //   })(fnRef, "step//module_path//fnName");
    fn create_inline_step_registration(&self, step_id: &str, fn_ref: Expr, fn_name: &str) -> Stmt {
        let mut body = vec![Self::registry_lookup_stmt(
            "__wf_sym",
            "__wf_reg",
            STEP_REGISTRY_KEY,
            &[],
        )];
        body.extend(Self::step_registration_stmts(
            "__wf_reg",
            &Self::ident_expr("__wf_fn"),
            &Self::ident_expr("__wf_id"),
            fn_name,
        ));
        Self::iife_stmt(
            &["__wf_fn", "__wf_id"],
            body,
            vec![fn_ref, *Self::str_lit(step_id)],
        )
    }

    // Create an inline closure variable access expression (step mode).
    // Instead of importing __private_getClosureVars from "workflow/internal/private",
    // we inline the access as a self-contained IIFE that reads from the global
    // AsyncLocalStorage context.
    //
    // Generates:
    //   (function() {
    //     var __wf_ctx = globalThis[Symbol.for("WORKFLOW_STEP_CONTEXT_STORAGE")],
    //         __wf_store = __wf_ctx && __wf_ctx.getStore();
    //     if (!__wf_store) throw new Error("Closure variables can only be accessed inside a step
    // function");     return __wf_store.closureVars || {};
    //   })()
    fn create_inline_get_closure_vars(&self) -> Expr {
        let ident =
            |name: &str| -> Ident { Ident::new(name.into(), DUMMY_SP, SyntaxContext::empty()) };
        let ident_expr = |name: &str| -> Box<Expr> { Box::new(Expr::Ident(ident(name))) };

        // var __wf_ctx = globalThis[Symbol.for("WORKFLOW_STEP_CONTEXT_STORAGE")]
        let ctx_decl = VarDeclarator {
            span: DUMMY_SP,
            name: Pat::Ident(BindingIdent {
                id: ident("__wf_ctx"),
                type_ann: None,
            }),
            init: Some(Box::new(Expr::Member(MemberExpr {
                span: DUMMY_SP,
                obj: ident_expr("globalThis"),
                prop: MemberProp::Computed(ComputedPropName {
                    span: DUMMY_SP,
                    expr: Box::new(Expr::Call(CallExpr {
                        span: DUMMY_SP,
                        ctxt: SyntaxContext::empty(),
                        callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                            span: DUMMY_SP,
                            obj: ident_expr("Symbol"),
                            prop: MemberProp::Ident(IdentName {
                                span: DUMMY_SP,
                                sym: "for".into(),
                            }),
                        }))),
                        args: vec![ExprOrSpread {
                            spread: None,
                            expr: Box::new(Expr::Lit(Lit::Str(Str {
                                span: DUMMY_SP,
                                value: "WORKFLOW_STEP_CONTEXT_STORAGE".into(),
                                raw: None,
                            }))),
                        }],
                        type_args: None,
                    })),
                }),
            }))),
            definite: false,
        };

        // __wf_store = __wf_ctx && __wf_ctx.getStore()
        let store_decl = VarDeclarator {
            span: DUMMY_SP,
            name: Pat::Ident(BindingIdent {
                id: ident("__wf_store"),
                type_ann: None,
            }),
            init: Some(Box::new(Expr::Bin(BinExpr {
                span: DUMMY_SP,
                op: BinaryOp::LogicalAnd,
                left: ident_expr("__wf_ctx"),
                right: Box::new(Expr::Call(CallExpr {
                    span: DUMMY_SP,
                    ctxt: SyntaxContext::empty(),
                    callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                        span: DUMMY_SP,
                        obj: ident_expr("__wf_ctx"),
                        prop: MemberProp::Ident(IdentName {
                            span: DUMMY_SP,
                            sym: "getStore".into(),
                        }),
                    }))),
                    args: vec![],
                    type_args: None,
                })),
            }))),
            definite: false,
        };

        // if (!__wf_store) throw new Error("Closure variables can only be accessed inside a step
        // function"); return __wf_store.closureVars || {};
        let throw_if_missing = Stmt::If(IfStmt {
            span: DUMMY_SP,
            test: Box::new(Expr::Unary(UnaryExpr {
                span: DUMMY_SP,
                op: UnaryOp::Bang,
                arg: ident_expr("__wf_store"),
            })),
            cons: Box::new(Stmt::Throw(ThrowStmt {
                span: DUMMY_SP,
                arg: Box::new(Expr::New(NewExpr {
                    span: DUMMY_SP,
                    ctxt: SyntaxContext::empty(),
                    callee: ident_expr("Error"),
                    args: Some(vec![ExprOrSpread {
                        spread: None,
                        expr: Box::new(Expr::Lit(Lit::Str(Str {
                            span: DUMMY_SP,
                            value: "Closure variables can only be accessed inside a step function"
                                .into(),
                            raw: None,
                        }))),
                    }]),
                    type_args: None,
                })),
            })),
            alt: None,
        });

        let return_stmt = Stmt::Return(ReturnStmt {
            span: DUMMY_SP,
            arg: Some(Box::new(Expr::Bin(BinExpr {
                span: DUMMY_SP,
                op: BinaryOp::LogicalOr,
                left: Box::new(Expr::Member(MemberExpr {
                    span: DUMMY_SP,
                    obj: ident_expr("__wf_store"),
                    prop: MemberProp::Ident(IdentName {
                        span: DUMMY_SP,
                        sym: "closureVars".into(),
                    }),
                })),
                right: Box::new(Expr::Object(ObjectLit {
                    span: DUMMY_SP,
                    props: vec![],
                })),
            }))),
        });

        let function_body = fn_body(
            DUMMY_SP,
            SyntaxContext::empty(),
            vec![
                Stmt::Decl(Decl::Var(Box::new(VarDecl {
                    span: DUMMY_SP,
                    ctxt: SyntaxContext::empty(),
                    kind: VarDeclKind::Var,
                    declare: false,
                    decls: vec![ctx_decl, store_decl],
                }))),
                throw_if_missing,
                return_stmt,
            ],
        );

        // (function() { ... })()
        Expr::Call(CallExpr {
            span: DUMMY_SP,
            ctxt: SyntaxContext::empty(),
            callee: Callee::Expr(Box::new(Expr::Paren(ParenExpr {
                span: DUMMY_SP,
                expr: Box::new(Expr::Fn(FnExpr {
                    ident: None,
                    function: Box::new(Function {
                        this_param: None,
                        params: vec![],
                        decorators: vec![],
                        span: DUMMY_SP,
                        ctxt: SyntaxContext::empty(),
                        body: Some(function_body),
                        is_generator: false,
                        is_async: false,
                        type_params: None,
                        return_type: None,
                    }),
                })),
            }))),
            args: vec![],
            type_args: None,
        })
    }

    // Wrap an expression with `.bind(this)` so the resulting proxy captures
    // the caller's lexical `this`. Used when the original step was an arrow
    // function whose body referenced the enclosing function's `this`.
    fn wrap_with_bind_this(expr: Expr) -> Expr {
        Expr::Call(CallExpr {
            span: DUMMY_SP,
            ctxt: SyntaxContext::empty(),
            callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                span: DUMMY_SP,
                obj: Box::new(expr),
                prop: MemberProp::Ident(IdentName::new("bind".into(), DUMMY_SP)),
            }))),
            args: vec![ExprOrSpread {
                spread: None,
                expr: Box::new(Expr::This(ThisExpr { span: DUMMY_SP })),
            }],
            type_args: None,
        })
    }

    // Same as `create_step_proxy_reference` but wrapped with `.bind(this)`
    // when `bind_this` is true.
    fn create_step_proxy_reference_maybe_bound(
        &self,
        step_id: &str,
        closure_vars: &[String],
        bind_this: bool,
    ) -> Expr {
        let proxy = self.create_step_proxy_reference(step_id, closure_vars);
        if bind_this {
            Self::wrap_with_bind_this(proxy)
        } else {
            proxy
        }
    }

    // Create a proxy reference: globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step_id", closure_fn) (workflow mode)
    fn create_step_proxy_reference(&self, step_id: &str, closure_vars: &[String]) -> Expr {
        let mut args = vec![ExprOrSpread {
            spread: None,
            expr: Box::new(Expr::Lit(Lit::Str(Str {
                span: DUMMY_SP,
                value: step_id.into(),
                raw: None,
            }))),
        }];

        // If there are closure variables, add them as a second argument
        if !closure_vars.is_empty() {
            // Create arrow function: () => ({ var1, var2 })
            let closure_obj = Expr::Object(ObjectLit {
                span: DUMMY_SP,
                props: closure_vars
                    .iter()
                    .map(|var_name| {
                        PropOrSpread::Prop(Box::new(Prop::Shorthand(Ident::new(
                            var_name.clone().into(),
                            DUMMY_SP,
                            SyntaxContext::empty(),
                        ))))
                    })
                    .collect(),
            });

            let closure_fn = Expr::Arrow(ArrowExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                params: vec![],
                body: Box::new(ArrowBody::Expr(Box::new(closure_obj))),
                is_async: false,
                is_generator: false,
                type_params: None,
                return_type: None,
            });

            args.push(ExprOrSpread {
                spread: None,
                expr: Box::new(closure_fn),
            });
        }

        Expr::Call(CallExpr {
            span: DUMMY_SP,
            ctxt: SyntaxContext::empty(),
            callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                span: DUMMY_SP,
                obj: Box::new(Expr::Ident(Ident::new(
                    "globalThis".into(),
                    DUMMY_SP,
                    SyntaxContext::empty(),
                ))),
                prop: MemberProp::Computed(ComputedPropName {
                    span: DUMMY_SP,
                    expr: Box::new(Expr::Call(CallExpr {
                        span: DUMMY_SP,
                        ctxt: SyntaxContext::empty(),
                        callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                            span: DUMMY_SP,
                            obj: Box::new(Expr::Ident(Ident::new(
                                "Symbol".into(),
                                DUMMY_SP,
                                SyntaxContext::empty(),
                            ))),
                            prop: MemberProp::Ident(IdentName::new("for".into(), DUMMY_SP)),
                        }))),
                        args: vec![ExprOrSpread {
                            spread: None,
                            expr: Box::new(Expr::Lit(Lit::Str(Str {
                                span: DUMMY_SP,
                                value: "WORKFLOW_USE_STEP".into(),
                                raw: None,
                            }))),
                        }],
                        type_args: None,
                    })),
                }),
            }))),
            args,
            type_args: None,
        })
    }

    fn create_step_proxy(&self, step_id: &str) -> Expr {
        Expr::Call(CallExpr {
            span: DUMMY_SP,
            ctxt: SyntaxContext::empty(),
            callee: Callee::Expr(Box::new(Expr::Call(CallExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                    span: DUMMY_SP,
                    obj: Box::new(Expr::Ident(Ident::new(
                        "globalThis".into(),
                        DUMMY_SP,
                        SyntaxContext::empty(),
                    ))),
                    prop: MemberProp::Computed(ComputedPropName {
                        span: DUMMY_SP,
                        expr: Box::new(Expr::Call(CallExpr {
                            span: DUMMY_SP,
                            ctxt: SyntaxContext::empty(),
                            callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                                span: DUMMY_SP,
                                obj: Box::new(Expr::Ident(Ident::new(
                                    "Symbol".into(),
                                    DUMMY_SP,
                                    SyntaxContext::empty(),
                                ))),
                                prop: MemberProp::Ident(IdentName::new("for".into(), DUMMY_SP)),
                            }))),
                            args: vec![ExprOrSpread {
                                spread: None,
                                expr: Box::new(Expr::Lit(Lit::Str(Str {
                                    span: DUMMY_SP,
                                    value: "WORKFLOW_USE_STEP".into(),
                                    raw: None,
                                }))),
                            }],
                            type_args: None,
                        })),
                    }),
                }))),
                args: vec![ExprOrSpread {
                    spread: None,
                    expr: Box::new(Expr::Lit(Lit::Str(Str {
                        span: DUMMY_SP,
                        value: step_id.into(),
                        raw: None,
                    }))),
                }],
                type_args: None,
            }))),
            args: vec![],
            type_args: None,
        })
    }

    // Create an initializer for a step function in workflow mode
    // Produces: globalThis[Symbol.for("WORKFLOW_USE_STEP")](step_id)
    fn create_step_initializer(&self, step_id: &str) -> Expr {
        Expr::Call(CallExpr {
            span: DUMMY_SP,
            ctxt: SyntaxContext::empty(),
            callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                span: DUMMY_SP,
                obj: Box::new(Expr::Ident(Ident::new(
                    "globalThis".into(),
                    DUMMY_SP,
                    SyntaxContext::empty(),
                ))),
                prop: MemberProp::Computed(ComputedPropName {
                    span: DUMMY_SP,
                    expr: Box::new(Expr::Call(CallExpr {
                        span: DUMMY_SP,
                        ctxt: SyntaxContext::empty(),
                        callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                            span: DUMMY_SP,
                            obj: Box::new(Expr::Ident(Ident::new(
                                "Symbol".into(),
                                DUMMY_SP,
                                SyntaxContext::empty(),
                            ))),
                            prop: MemberProp::Ident(IdentName::new("for".into(), DUMMY_SP)),
                        }))),
                        args: vec![ExprOrSpread {
                            spread: None,
                            expr: Box::new(Expr::Lit(Lit::Str(Str {
                                span: DUMMY_SP,
                                value: "WORKFLOW_USE_STEP".into(),
                                raw: None,
                            }))),
                        }],
                        type_args: None,
                    })),
                }),
            }))),
            args: vec![ExprOrSpread {
                spread: None,
                expr: Box::new(Expr::Lit(Lit::Str(Str {
                    span: DUMMY_SP,
                    value: step_id.into(),
                    raw: None,
                }))),
            }],
            type_args: None,
        })
    }

    // Create a statement that adds workflowId property to a function
    fn create_workflow_id_assignment(&self, fn_name: &str, span: swc_core::common::Span) -> Stmt {
        // For workflow ID generation, normalize auto-generated __default variants to "default"
        // Only do this if the name was auto-generated for an anonymous default export,
        // not if the user explicitly named their function "__default"
        let id_name = if (fn_name == "__default" || fn_name.starts_with("__default$"))
            && self
                .workflow_export_to_const_name
                .get("default")
                .is_some_and(|const_name| const_name == fn_name)
        {
            "default"
        } else {
            fn_name
        };
        let workflow_id = self.create_id(Some(id_name), span, true);

        // Create: functionName.workflowId = "workflowId"
        Stmt::Expr(ExprStmt {
            span: DUMMY_SP,
            expr: Box::new(Expr::Assign(AssignExpr {
                span: DUMMY_SP,
                op: AssignOp::Assign,
                left: AssignTarget::Simple(SimpleAssignTarget::Member(MemberExpr {
                    span: DUMMY_SP,
                    obj: Box::new(Expr::Ident(Ident::new(
                        fn_name.into(),
                        DUMMY_SP,
                        SyntaxContext::empty(),
                    ))),
                    prop: MemberProp::Ident(IdentName::new("workflowId".into(), DUMMY_SP)),
                })),
                right: Box::new(Expr::Lit(Lit::Str(Str {
                    span: DUMMY_SP,
                    value: workflow_id.into(),
                    raw: None,
                }))),
            })),
        })
    }

    // Create the step registration statement: inline IIFE registration
    fn create_step_registration_stmt(&self, fn_name: &str, span: swc_core::common::Span) -> Stmt {
        let step_id = self.create_id(Some(fn_name), span, false);
        let fn_ref = Expr::Ident(Ident::new(fn_name.into(), DUMMY_SP, SyntaxContext::empty()));
        self.create_inline_step_registration(&step_id, fn_ref, fn_name)
    }

    // Create a workflow registration call for workflow mode:
    // globalThis.__private_workflows.set("workflowId", functionName);
    fn create_workflow_registration(&self, fn_name: &str, span: swc_core::common::Span) -> Stmt {
        // Generate the workflow ID (same logic as create_workflow_id_assignment)
        let id_name = if (fn_name == "__default" || fn_name.starts_with("__default$"))
            && self
                .workflow_export_to_const_name
                .get("default")
                .is_some_and(|const_name| const_name == fn_name)
        {
            "default"
        } else {
            fn_name
        };
        let workflow_id = self.create_id(Some(id_name), span, true);

        // Create: globalThis.__private_workflows.set("workflowId", functionName)
        Stmt::Expr(ExprStmt {
            span: DUMMY_SP,
            expr: Box::new(Expr::Call(CallExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                callee: Callee::Expr(Box::new(Expr::Member(MemberExpr {
                    span: DUMMY_SP,
                    obj: Box::new(Expr::Member(MemberExpr {
                        span: DUMMY_SP,
                        obj: Box::new(Expr::Ident(Ident::new(
                            "globalThis".into(),
                            DUMMY_SP,
                            SyntaxContext::empty(),
                        ))),
                        prop: MemberProp::Ident(IdentName::new(
                            "__private_workflows".into(),
                            DUMMY_SP,
                        )),
                    })),
                    prop: MemberProp::Ident(IdentName::new("set".into(), DUMMY_SP)),
                }))),
                args: vec![
                    // First argument: workflow ID
                    ExprOrSpread {
                        spread: None,
                        expr: Box::new(Expr::Lit(Lit::Str(Str {
                            span: DUMMY_SP,
                            value: workflow_id.into(),
                            raw: None,
                        }))),
                    },
                    // Second argument: function reference
                    ExprOrSpread {
                        spread: None,
                        expr: Box::new(Expr::Ident(Ident::new(
                            fn_name.into(),
                            DUMMY_SP,
                            SyntaxContext::empty(),
                        ))),
                    },
                ],
                type_args: None,
            })),
        })
    }

    // Record a step function for inline registration after its declaration.
    // In step mode, the inline IIFE registration will be inserted right after
    // the function declaration in visit_mut_module_items.
    fn create_registration_call(&mut self, name: &str, span: swc_core::common::Span) {
        // Only register each function once
        if !self.registered_functions.contains(name) {
            self.registered_functions.insert(name.to_string());
            self.step_functions_needing_id
                .push((name.to_string(), span));
        }
    }

    // Check if a function should be treated as a step function
    fn should_transform_function(&self, function: &Function, is_exported: bool) -> bool {
        let has_directive = self.has_use_step_directive(&function.body);

        // Function has explicit directive OR file has directive and function is exported
        // Note: async is no longer required for step functions
        has_directive || (self.has_file_step_directive && is_exported)
    }

    // Check if a function should be treated as a workflow function
    fn should_transform_workflow_function(&self, function: &Function, is_exported: bool) -> bool {
        let has_directive = self.has_use_workflow_directive(&function.body);

        // Function has explicit directive OR file has workflow directive and function is exported
        (has_directive || (self.has_file_workflow_directive && is_exported)) && function.is_async
    }

    // Legacy method - now replaced by analyze_usage_comprehensive
    // TODO: Remove this once we're confident the new implementation works
    #[allow(dead_code)]
    fn analyze_import_usage(&self, module: &Module) -> HashSet<String> {
        let mut used_identifiers = HashSet::new();
        let mut visitor = UsageCollector {
            used_identifiers: &mut used_identifiers,
            step_function_names: &self.step_function_names,
            in_step_function: false,
        };

        for item in &module.body {
            match item {
                ModuleItem::ModuleDecl(ModuleDecl::Import(_)) => {
                    // Skip import declarations
                }
                _ => {
                    // Visit all other items
                    let mut item_clone = item.clone();
                    item_clone.visit_mut_with(&mut visitor);
                }
            }
        }

        used_identifiers
    }

    // Remove dead code (unused functions, variables, statements, and imports) recursively
    /// Whether any initializer in `var_decl` contains a class expression that
    /// was wrapped in a registration IIFE.
    fn contains_registered_class_expr(&self, var_decl: &VarDecl) -> bool {
        if self.registered_class_expr_spans.is_empty() {
            return false;
        }
        struct Finder<'a> {
            spans: &'a HashSet<swc_core::common::Span>,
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
            spans: &self.registered_class_expr_spans,
            found: false,
        };
        var_decl.visit_with(&mut finder);
        finder.found
    }

    fn remove_dead_code(&self, items: &mut Vec<ModuleItem>) {
        // Only runs in workflow and step mode
        if !matches!(self.mode, TransformMode::Workflow | TransformMode::Step) {
            return;
        }

        // Keep removing dead code until no more changes are made
        loop {
            // Analyze which identifiers are used
            let module = Module {
                span: DUMMY_SP,
                body: items.clone(),
                shebang: None,
            };
            let used_identifiers = self.analyze_usage_comprehensive(&module);

            // Note: used_identifiers now contains only actually referenced identifiers

            let mut items_changed = false;
            let mut items_to_remove = Vec::new();

            // Check each item for whether it should be removed
            for (i, item) in items.iter().enumerate() {
                let should_remove = match item {
                    // Remove unused function declarations
                    ModuleItem::Stmt(Stmt::Decl(Decl::Fn(fn_decl))) => {
                        let fn_name = fn_decl.ident.sym.to_string();
                        // Don't remove if it's used or if it's a step/workflow function
                        !used_identifiers.contains(&fn_name)
                            && !self.step_function_names.contains(&fn_name)
                            && !self.workflow_function_names.contains(&fn_name)
                    }
                    // Remove unused variable declarations, unless evaluating an
                    // initializer registers a class (see
                    // `registered_class_expr_spans`).
                    ModuleItem::Stmt(Stmt::Decl(Decl::Var(var_decl))) => {
                        if self.contains_registered_class_expr(var_decl) {
                            continue;
                        }
                        // Check if all variables in this declaration are unused
                        var_decl.decls.iter().all(|declarator| {
                            match &declarator.name {
                                Pat::Ident(binding) => {
                                    let name = binding.id.sym.to_string();
                                    !used_identifiers.contains(&name)
                                        && !self.step_function_names.contains(&name)
                                        && !self.workflow_function_names.contains(&name)
                                }
                                // For destructuring patterns, be conservative and keep them
                                // unless we can determine all bindings are unused
                                Pat::Array(array_pat) => {
                                    self.all_bindings_unused(array_pat, &used_identifiers)
                                }
                                Pat::Object(obj_pat) => {
                                    self.all_object_bindings_unused(obj_pat, &used_identifiers)
                                }
                                _ => false, // Keep other patterns
                            }
                        })
                    }
                    // Remove unused expression statements (but keep side effects and directives)
                    ModuleItem::Stmt(Stmt::Expr(expr_stmt)) => {
                        // Don't remove expression statements that might have side effects
                        // Only remove pure identifier expressions and non-string literals
                        match &*expr_stmt.expr {
                            Expr::Ident(_) => true,
                            // Keep all string literals (might be directives or misspelled
                            // directives)
                            Expr::Lit(Lit::Str(_)) => false,
                            Expr::Lit(_) => true,
                            _ => false,
                        }
                    }
                    // Remove empty statements
                    ModuleItem::Stmt(Stmt::Empty(_)) => true,
                    // Don't remove exports, imports (handled separately), or other items
                    _ => false,
                };

                if should_remove {
                    items_to_remove.push(i);
                }
            }

            // Remove unused items (in reverse order to maintain indices)
            if !items_to_remove.is_empty() {
                items_changed = true;
                for i in items_to_remove.into_iter().rev() {
                    items.remove(i);
                }
            }

            // Remove unused imports
            let mut imports_to_remove = Vec::new();
            let mut imports_modified = false;

            for (i, item) in items.iter_mut().enumerate() {
                if let ModuleItem::ModuleDecl(ModuleDecl::Import(import_decl)) = item {
                    let mut new_specifiers = Vec::new();

                    for spec in &import_decl.specifiers {
                        let local_name = match spec {
                            ImportSpecifier::Named(named) => named.local.sym.to_string(),
                            ImportSpecifier::Default(default) => default.local.sym.to_string(),
                            ImportSpecifier::Namespace(ns) => ns.local.sym.to_string(),
                        };

                        // Keep the import if it's used
                        if used_identifiers.contains(&local_name) {
                            new_specifiers.push(spec.clone());
                        }
                    }

                    // Update or mark for removal
                    if new_specifiers.is_empty() {
                        imports_to_remove.push(i);
                    } else if new_specifiers.len() != import_decl.specifiers.len() {
                        imports_modified = true;
                        import_decl.specifiers = new_specifiers;
                    }
                }
            }

            // Remove imports marked for removal (in reverse order to maintain indices)
            let imports_removed = !imports_to_remove.is_empty();
            for i in imports_to_remove.into_iter().rev() {
                items.remove(i);
            }

            // If nothing changed, we're done
            if !items_changed && !imports_removed && !imports_modified {
                break;
            }
        }
    }

    // Helper to check if all bindings in an array pattern are unused
    fn all_bindings_unused(
        &self,
        array_pat: &ArrayPat,
        used_identifiers: &HashSet<String>,
    ) -> bool {
        array_pat.elems.iter().all(|elem| {
            match elem {
                Some(pat) => {
                    match pat {
                        Pat::Ident(binding) => {
                            let name = binding.id.sym.to_string();
                            !used_identifiers.contains(&name)
                                && !self.step_function_names.contains(&name)
                                && !self.workflow_function_names.contains(&name)
                        }
                        Pat::Array(nested) => self.all_bindings_unused(nested, used_identifiers),
                        Pat::Object(nested) => {
                            self.all_object_bindings_unused(nested, used_identifiers)
                        }
                        _ => false, // Keep other patterns
                    }
                }
                None => true, // Holes in array patterns are fine
            }
        })
    }

    // Helper to check if all bindings in an object pattern are unused
    fn all_object_bindings_unused(
        &self,
        obj_pat: &ObjectPat,
        used_identifiers: &HashSet<String>,
    ) -> bool {
        obj_pat.props.iter().all(|prop| {
            match prop {
                ObjectPatProp::KeyValue(kv) => {
                    match &*kv.value {
                        Pat::Ident(binding) => {
                            let name = binding.id.sym.to_string();
                            !used_identifiers.contains(&name)
                                && !self.step_function_names.contains(&name)
                                && !self.workflow_function_names.contains(&name)
                        }
                        Pat::Array(nested) => self.all_bindings_unused(nested, used_identifiers),
                        Pat::Object(nested) => {
                            self.all_object_bindings_unused(nested, used_identifiers)
                        }
                        _ => false, // Keep other patterns
                    }
                }
                ObjectPatProp::Assign(assign) => {
                    let name = assign.key.sym.to_string();
                    !used_identifiers.contains(&name)
                        && !self.step_function_names.contains(&name)
                        && !self.workflow_function_names.contains(&name)
                }
                ObjectPatProp::Rest(rest) => {
                    match &*rest.arg {
                        Pat::Ident(binding) => {
                            let name = binding.id.sym.to_string();
                            !used_identifiers.contains(&name)
                                && !self.step_function_names.contains(&name)
                                && !self.workflow_function_names.contains(&name)
                        }
                        _ => false, // Keep other patterns
                    }
                }
            }
        })
    }

    // Comprehensive usage analysis that considers all remaining code
    fn analyze_usage_comprehensive(&self, module: &Module) -> HashSet<String> {
        let mut used_identifiers = HashSet::new();

        // First, mark exported identifiers as used
        for item in &module.body {
            if let ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export_decl)) = item {
                match &export_decl.decl {
                    Decl::Fn(fn_decl) => {
                        let fn_name = fn_decl.ident.sym.to_string();
                        // Exported functions are considered used unless they're step functions
                        if !self.step_function_names.contains(&fn_name) {
                            used_identifiers.insert(fn_name);
                        }
                    }
                    Decl::Var(var_decl) => {
                        for declarator in &var_decl.decls {
                            if let Pat::Ident(binding) = &declarator.name {
                                used_identifiers.insert(binding.id.sym.to_string());
                            }
                        }
                    }
                    _ => {}
                }
            }
        }

        // Then, visit all items to find used identifiers
        let mut visitor = ComprehensiveUsageCollector {
            used_identifiers: &mut used_identifiers,
            step_function_names: &self.step_function_names,
            analyze_step_function_bodies: self.mode == TransformMode::Step,
            current_function: None,
        };

        // Visit the module directly (not clones) to analyze the already-transformed code
        let mut module_clone = module.clone();
        module_clone.visit_mut_with(&mut visitor);

        used_identifiers
    }

    // Check if a function has a step directive (regardless of async status)
    fn has_step_directive(&self, function: &Function, is_exported: bool) -> bool {
        (self.has_file_step_directive && is_exported) || self.has_use_step_directive(&function.body)
    }

    // Check if a function has a workflow directive (regardless of async status)
    fn has_workflow_directive(&self, function: &Function, is_exported: bool) -> bool {
        let from_file = self.has_file_workflow_directive && is_exported;
        let from_body = self.has_use_workflow_directive(&function.body);
        tracing::trace!(
            "has_workflow_directive -> file={}, body={}",
            from_file,
            from_body
        );
        from_file || from_body
    }

    // Check if an arrow function has a step directive (regardless of async status)
    fn has_step_directive_arrow(&self, arrow_fn: &ArrowExpr, is_exported: bool) -> bool {
        (self.has_file_step_directive && is_exported)
            || self.has_use_step_directive_arrow(&arrow_fn.body)
    }

    // Check if an arrow function has a workflow directive (regardless of async status)
    fn has_workflow_directive_arrow(&self, arrow_fn: &ArrowExpr, is_exported: bool) -> bool {
        (self.has_file_workflow_directive && is_exported)
            || self.has_use_workflow_directive_arrow(&arrow_fn.body)
    }

    // Generate metadata comment for the transformed file
    fn generate_metadata_comment(&self) -> String {
        let mut metadata = std::collections::HashMap::new();

        // Build steps metadata (including object properties)
        if !self.step_function_names.is_empty()
            || !self.object_property_workflow_conversions.is_empty()
        {
            // Steps hoisted out of an enclosing function are registered (and
            // looked up) under a namespaced name like
            // "myWorkflow/_anonymousStep0", and are listed under that name so
            // that same-named nested steps of different workflows each get an
            // entry. Their bare local names are skipped unless a module-level
            // step also uses the name (e.g. a top-level step `act` alongside
            // a nested step `act`).
            let step_names: std::collections::BTreeSet<&String> = self
                .step_function_names
                .iter()
                .filter(|fn_name| self.is_module_level_step(fn_name))
                .chain(self.nested_step_full_names.iter())
                .collect();
            let mut steps_entries: Vec<String> = step_names
                .into_iter()
                .map(|fn_name| {
                    let step_id = self.create_id(Some(fn_name), DUMMY_SP, false);
                    format!("\"{}\":{{\"stepId\":\"{}\"}}", fn_name, step_id)
                })
                .collect();

            // Add object property step functions to metadata, keyed by the
            // namespaced name from the step ID (e.g. "myWorkflow/helpers/act")
            // so same-named objects in different workflows don't collide.
            let step_id_prefix = format!("step//{}//", self.get_module_path());
            for (parent_var, prop_name, step_id) in &self.object_property_workflow_conversions {
                let key = step_id
                    .strip_prefix(&step_id_prefix)
                    .map(|name| name.to_string())
                    .unwrap_or_else(|| format!("{}/{}", parent_var, prop_name));
                steps_entries.push(format!("\"{}\":{{\"stepId\":\"{}\"}}", key, step_id));
            }

            if !steps_entries.is_empty() {
                steps_entries.sort();
                metadata.insert("steps", format!("{{{}}}", steps_entries.join(",")));
            }
        }

        // Build workflows metadata
        if !self.workflow_function_names.is_empty() {
            // Sort function names for deterministic ordering
            let mut sorted_workflow_names: Vec<_> = self.workflow_function_names.iter().collect();
            sorted_workflow_names.sort();

            let workflow_entries: Vec<String> = sorted_workflow_names
                .into_iter()
                .map(|fn_name| {
                    let fn_name_str: &str = fn_name;
                    // Look up the actual const/function name for this export
                    let actual_name = self
                        .workflow_export_to_const_name
                        .get(fn_name_str)
                        .map(|s| s.as_str())
                        .unwrap_or(fn_name_str);
                    // For auto-generated __default names (anonymous default exports),
                    // normalize to "default" for the workflow ID
                    let id_name = if (actual_name == "__default"
                        || actual_name.starts_with("__default$"))
                        && fn_name_str == "default"
                    {
                        "default"
                    } else {
                        actual_name
                    };
                    let workflow_id = self.create_id(Some(id_name), DUMMY_SP, true);
                    format!("\"{}\":{{\"workflowId\":\"{}\"}}", fn_name_str, workflow_id)
                })
                .collect();

            metadata.insert("workflows", format!("{{{}}}", workflow_entries.join(",")));
        }

        // Build classes metadata
        if !self.classes_for_manifest.is_empty() {
            let mut sorted_classes: Vec<_> = self.classes_for_manifest.iter().collect();
            sorted_classes.sort();

            let module_path = self.get_module_path();
            let class_entries: Vec<String> = sorted_classes
                .into_iter()
                .map(|class_name| {
                    let class_id = naming::format_name("class", &module_path, class_name);
                    format!("\"{}\":{{\"classId\":\"{}\"}}", class_name, class_id)
                })
                .collect();

            metadata.insert("classes", format!("{{{}}}", class_entries.join(",")));
        }

        // Build the final comment structure
        let relative_filename = self.filename.replace('\\', "/"); // Normalize path separators
        let mut parts = Vec::new();

        if metadata.contains_key("workflows") {
            parts.push(format!(
                "\"workflows\":{{\"{}\":{}}}",
                relative_filename, metadata["workflows"]
            ));
        }
        if metadata.contains_key("steps") {
            parts.push(format!(
                "\"steps\":{{\"{}\":{}}}",
                relative_filename, metadata["steps"]
            ));
        }
        if metadata.contains_key("classes") {
            parts.push(format!(
                "\"classes\":{{\"{}\":{}}}",
                relative_filename, metadata["classes"]
            ));
        }

        if parts.is_empty() {
            String::new()
        } else {
            format!("/**__internal_workflows{{{}}}*/", parts.join(","))
        }
    }
}

// Helper visitor to collect identifier usage
struct UsageCollector<'a> {
    used_identifiers: &'a mut HashSet<String>,
    step_function_names: &'a HashSet<String>,
    in_step_function: bool,
}

impl<'a> VisitMut for UsageCollector<'a> {
    fn visit_mut_fn_decl(&mut self, fn_decl: &mut FnDecl) {
        let fn_name = fn_decl.ident.sym.to_string();
        let is_step_function = self.step_function_names.contains(&fn_name);

        if is_step_function {
            // Don't visit step function bodies
            return;
        }

        fn_decl.visit_mut_children_with(self);
    }

    fn visit_mut_ident(&mut self, ident: &mut Ident) {
        if !self.in_step_function {
            self.used_identifiers.insert(ident.sym.to_string());
        }
    }

    fn visit_mut_export_decl(&mut self, export_decl: &mut ExportDecl) {
        if let Decl::Fn(fn_decl) = &mut export_decl.decl {
            let fn_name = fn_decl.ident.sym.to_string();
            if self.step_function_names.contains(&fn_name) {
                // Don't visit step function bodies
                return;
            }
        }
        export_decl.visit_mut_children_with(self);
    }

    fn visit_mut_var_declarator(&mut self, var_decl: &mut VarDeclarator) {
        // Check if this is a step function assigned to a variable
        if let Some(init) = &var_decl.init
            && let Pat::Ident(binding) = &var_decl.name {
                let name = binding.id.sym.to_string();

                let is_step_fn = match &**init {
                    Expr::Fn(_) | Expr::Arrow(_) => self.step_function_names.contains(&name),
                    _ => false,
                };

                if is_step_fn {
                    // Don't visit the initializer if it's a step function
                    return;
                }
            }

        var_decl.visit_mut_children_with(self);
    }

    noop_visit_mut_type!();
}

// Comprehensive usage collector that tracks identifier usage (calls, not declarations)
struct ComprehensiveUsageCollector<'a> {
    used_identifiers: &'a mut HashSet<String>,
    step_function_names: &'a HashSet<String>,
    analyze_step_function_bodies: bool,
    current_function: Option<String>,
}

impl<'a> VisitMut for ComprehensiveUsageCollector<'a> {
    fn visit_mut_module_item(&mut self, item: &mut ModuleItem) {
        match item {
            ModuleItem::ModuleDecl(ModuleDecl::Import(_)) => {
                // Skip import declarations
            }
            ModuleItem::Stmt(Stmt::Decl(Decl::Fn(_))) => {
                // Handle function declarations specially to avoid marking them as "used" by
                // declaration
                item.visit_mut_children_with(self);
            }
            ModuleItem::Stmt(Stmt::Decl(Decl::Var(_))) => {
                // Handle variable declarations specially
                item.visit_mut_children_with(self);
            }
            _ => {
                // Visit all other items
                item.visit_mut_children_with(self);
            }
        }
    }

    fn visit_mut_fn_decl(&mut self, fn_decl: &mut FnDecl) {
        let fn_name = fn_decl.ident.sym.to_string();
        let is_step_function = self.step_function_names.contains(&fn_name);

        if is_step_function && !self.analyze_step_function_bodies {
            // In workflow mode, step functions are replaced with proxies, so their
            // original bodies should not keep imports or local helpers alive.
            return;
        }

        // Set current function context and visit the body
        let prev_function = self.current_function.clone();
        self.current_function = Some(fn_name.clone());

        // Visit function parameters (which can contain default values that use other identifiers)
        for param in &mut fn_decl.function.params {
            param.visit_mut_with(self);
        }

        // Visit the function content to find used identifiers (but don't mark the function name
        // itself as used)
        if let Some(body) = &mut fn_decl.function.body {
            body.visit_mut_with(self);
        }

        self.current_function = prev_function;
    }

    fn visit_mut_call_expr(&mut self, call: &mut CallExpr) {
        // Track function calls specifically
        if let Callee::Expr(expr) = &call.callee
            && let Expr::Ident(ident) = &**expr {
                let name = ident.sym.to_string();
                self.used_identifiers.insert(name);
            }

        // Visit arguments
        call.visit_mut_children_with(self);
    }

    fn visit_mut_ident(&mut self, ident: &mut Ident) {
        // Track identifier usage, but be careful about function names in declarations
        let name = ident.sym.to_string();

        // Don't track the function name itself when it's being declared
        if let Some(current_fn) = &self.current_function
            && name == *current_fn {
                return; // Skip the function's own name in its declaration
            }

        self.used_identifiers.insert(name);
    }

    fn visit_mut_export_decl(&mut self, export_decl: &mut ExportDecl) {
        match &mut export_decl.decl {
            Decl::Fn(fn_decl) => {
                let fn_name = fn_decl.ident.sym.to_string();
                if self.step_function_names.contains(&fn_name) && !self.analyze_step_function_bodies
                {
                    // In workflow mode, step functions have their bodies replaced.
                    return;
                }

                // For exported functions, visit their body
                self.visit_mut_fn_decl(fn_decl);
            }
            Decl::Var(var_decl) => {
                // For exported variables, visit their initializers
                for declarator in &mut var_decl.decls {
                    self.visit_mut_var_declarator(declarator);
                }
            }
            _ => {
                export_decl.visit_mut_children_with(self);
            }
        }
    }

    fn visit_mut_var_declarator(&mut self, var_decl: &mut VarDeclarator) {
        // Check if this is a step function assigned to a variable
        if let Some(init) = &var_decl.init
            && let Pat::Ident(binding) = &var_decl.name {
                let name = binding.id.sym.to_string();

                let is_step_fn = match &**init {
                    Expr::Fn(_) | Expr::Arrow(_) => self.step_function_names.contains(&name),
                    _ => false,
                };

                if is_step_fn && !self.analyze_step_function_bodies {
                    // In workflow mode, step function initializers are replaced.
                    return;
                }
            }

        // Only visit the initializer, not the variable name pattern, to avoid
        // marking the binding name itself as "used". However, destructuring
        // patterns can embed default-value initializer expressions (e.g. the
        // `TTL` in `const { ttl = TTL } = options;`) that reference other
        // declarations. Those references live inside the name pattern, so they
        // must be counted as uses or DCE will strip the still-referenced
        // declaration and produce a runtime ReferenceError (issue #2396).
        self.visit_pat_default_initializers(&mut var_decl.name);
        if let Some(init) = &mut var_decl.init {
            init.visit_mut_with(self);
        }
    }

    noop_visit_mut_type!();
}

impl<'a> ComprehensiveUsageCollector<'a> {
    /// Visit only the default-value initializer expressions (and computed keys)
    /// embedded in a binding pattern, without marking the pattern's binding
    /// names as "used". Destructuring defaults such as the `TTL` in
    /// `const { ttl = TTL } = options;` would otherwise be invisible to the
    /// usage collector, causing DCE to strip the referenced declaration.
    fn visit_pat_default_initializers(&mut self, pat: &mut Pat) {
        match pat {
            // A plain binding name has no embedded initializer to visit, and we
            // deliberately do not mark the binding name itself as used.
            Pat::Ident(_) => {}
            Pat::Array(array) => {
                for elem in array.elems.iter_mut().flatten() {
                    self.visit_pat_default_initializers(elem);
                }
            }
            Pat::Object(obj) => {
                for prop in &mut obj.props {
                    match prop {
                        ObjectPatProp::KeyValue(kv) => {
                            // A computed key (e.g. `{ [k]: v }`) references identifiers.
                            if let PropName::Computed(computed) = &mut kv.key {
                                computed.expr.visit_mut_with(self);
                            }
                            self.visit_pat_default_initializers(&mut kv.value);
                        }
                        // `{ ttl = TTL }` — `key` is the binding name (skip),
                        // `value` is the default initializer expression.
                        ObjectPatProp::Assign(assign) => {
                            if let Some(value) = &mut assign.value {
                                value.visit_mut_with(self);
                            }
                        }
                        ObjectPatProp::Rest(rest) => {
                            self.visit_pat_default_initializers(&mut rest.arg);
                        }
                    }
                }
            }
            // `[a = TTL]` / `{ x: y = TTL }` — `left` is the binding pattern
            // (which may itself contain defaults), `right` is the default value.
            Pat::Assign(assign) => {
                self.visit_pat_default_initializers(&mut assign.left);
                assign.right.visit_mut_with(self);
            }
            Pat::Rest(rest) => {
                self.visit_pat_default_initializers(&mut rest.arg);
            }
            // Expression patterns (e.g. `[obj.prop] = ...`) reference identifiers.
            Pat::Expr(expr) => {
                expr.visit_mut_with(self);
            }
            Pat::Invalid(_) => {}
        }
    }
}

/// Identifier used inside a class-expression registration IIFE to refer to
/// the class being registered (the IIFE's parameter).
const CLASS_EXPR_IIFE_PARAM: &str = "__wf_cls";

/// `Symbol.for` key of the global step registry (`Map<stepId, fn>`).
const STEP_REGISTRY_KEY: &str = "@workflow/core//registeredSteps";
/// `Symbol.for` key of the global serialization class registry (`Map<classId, class>`).
const CLASS_REGISTRY_KEY: &str = "workflow-class-registry";

/// Builders for the module-level code that registers a class's step methods,
/// getters, workflows and custom serialization.
///
/// Every builder takes `class_ref`, the identifier through which the emitted
/// code refers to the class. For class declarations this is the class name and
/// the statements are appended to the module body. For class expressions the
/// class has no guaranteed module-scope binding (`exports.Foo = class {}`,
/// `foo(class {})`, `var A = class {}, B = class {}`, ...), so the statements
/// are placed inside an IIFE that receives the class as its argument and
/// `class_ref` is that parameter. See `wrap_class_expr_with_registrations`.
impl StepTransform {
    fn ident(name: &str) -> Ident {
        Ident::new(name.into(), DUMMY_SP, SyntaxContext::empty())
    }

    fn ident_expr(name: &str) -> Box<Expr> {
        Box::new(Expr::Ident(Self::ident(name)))
    }

    fn str_lit(value: &str) -> Box<Expr> {
        Box::new(Expr::Lit(Lit::Str(Str {
            span: DUMMY_SP,
            value: value.into(),
            raw: None,
        })))
    }

    /// `class_ref.prop`
    fn member(obj: Box<Expr>, prop: &str) -> Box<Expr> {
        Box::new(Expr::Member(MemberExpr {
            span: DUMMY_SP,
            obj,
            prop: MemberProp::Ident(IdentName::new(prop.into(), DUMMY_SP)),
        }))
    }

    /// `obj["name"]`
    fn computed_member(obj: Box<Expr>, name: &str) -> Box<Expr> {
        Box::new(Expr::Member(MemberExpr {
            span: DUMMY_SP,
            obj,
            prop: MemberProp::Computed(ComputedPropName {
                span: DUMMY_SP,
                expr: Self::str_lit(name),
            }),
        }))
    }

    /// `Object.getOwnPropertyDescriptor(target, "name").get`
    fn getter_ref(target: Box<Expr>, name: &str) -> Expr {
        Expr::Member(MemberExpr {
            span: DUMMY_SP,
            obj: Box::new(Expr::Call(CallExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                callee: Callee::Expr(Self::member(
                    Self::ident_expr("Object"),
                    "getOwnPropertyDescriptor",
                )),
                args: vec![
                    ExprOrSpread {
                        spread: None,
                        expr: target,
                    },
                    ExprOrSpread {
                        spread: None,
                        expr: Self::str_lit(name),
                    },
                ],
                type_args: None,
            })),
            prop: MemberProp::Ident(IdentName::new("get".into(), DUMMY_SP)),
        })
    }

    /// `target = value;` where `target` is a member expression.
    fn assign_stmt(target: Expr, value: Expr) -> Stmt {
        let Expr::Member(target) = target else {
            unreachable!("assignment targets built here are always member expressions");
        };
        Stmt::Expr(ExprStmt {
            span: DUMMY_SP,
            expr: Box::new(Expr::Assign(AssignExpr {
                span: DUMMY_SP,
                left: AssignTarget::Simple(SimpleAssignTarget::Member(target)),
                op: AssignOp::Assign,
                right: Box::new(value),
            })),
        })
    }

    /// `Object.defineProperty(target, "name", { value: "name", configurable: true })`
    fn define_name_stmt(target: &str, name: &str) -> Stmt {
        Self::define_property_stmt(
            Self::ident_expr(target),
            "name",
            vec![
                ("value", Self::str_lit(name)),
                ("configurable", Self::bool_lit(true)),
            ],
        )
    }

    fn var_stmt(name: &str, init: Expr) -> Stmt {
        Stmt::Decl(Decl::Var(Box::new(VarDecl {
            span: DUMMY_SP,
            ctxt: SyntaxContext::empty(),
            kind: VarDeclKind::Var,
            declare: false,
            decls: vec![VarDeclarator {
                span: DUMMY_SP,
                name: Pat::Ident(BindingIdent {
                    id: Self::ident(name),
                    type_ann: None,
                }),
                init: Some(Box::new(init)),
                definite: false,
            }],
        })))
    }

    /// Step mode: register `class_ref.method` as a step.
    fn build_static_step_registration(
        &self,
        class_ref: &str,
        method_name: &str,
        step_id: &str,
    ) -> Stmt {
        let fn_ref = *Self::member(Self::ident_expr(class_ref), method_name);
        self.create_inline_step_registration(step_id, fn_ref, method_name)
    }

    /// Step mode: register `class_ref.prototype["method"]` as a step.
    fn build_instance_step_registration(
        &self,
        class_ref: &str,
        method_name: &str,
        step_id: &str,
    ) -> Stmt {
        let fn_ref = *Self::computed_member(
            Self::member(Self::ident_expr(class_ref), "prototype"),
            method_name,
        );
        self.create_inline_step_registration(step_id, fn_ref, method_name)
    }

    /// Step mode: register the getter function of `class_ref.prototype` (or of
    /// `class_ref` itself for static getters) as a step.
    fn build_getter_step_registration(
        &self,
        class_ref: &str,
        getter_name: &str,
        step_id: &str,
        is_static: bool,
    ) -> Stmt {
        let target = if is_static {
            Self::ident_expr(class_ref)
        } else {
            Self::member(Self::ident_expr(class_ref), "prototype")
        };
        self.create_inline_step_registration(
            step_id,
            Self::getter_ref(target, getter_name),
            getter_name,
        )
    }

    /// Workflow mode: `class_ref.method = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step_id")`
    /// (or on `class_ref.prototype["method"]` for instance methods), replacing
    /// the method that was stripped from the class body.
    fn build_step_proxy_assignment(
        &self,
        class_ref: &str,
        method_name: &str,
        step_id: &str,
        is_static: bool,
    ) -> Stmt {
        let target = if is_static {
            Self::member(Self::ident_expr(class_ref), method_name)
        } else {
            Self::computed_member(
                Self::member(Self::ident_expr(class_ref), "prototype"),
                method_name,
            )
        };
        Self::assign_stmt(*target, self.create_step_initializer(step_id))
    }

    /// Workflow mode: redefine a stripped getter step as a property whose
    /// getter invokes the step proxy:
    ///
    /// ```js
    /// var __step_Class$getter = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step_id");
    /// Object.defineProperty(Class.prototype, "getter", {
    ///   get() { return __step_Class$getter.call(this); },
    ///   configurable: true,
    ///   enumerable: false
    /// });
    /// ```
    ///
    /// Static getters target `Class` and call the proxy without `this`.
    fn build_getter_step_definition(
        &self,
        class_ref: &str,
        class_name: &str,
        getter_name: &str,
        step_id: &str,
        is_static: bool,
    ) -> Vec<Stmt> {
        let var_name = format!(
            "__step_{}${}",
            sanitize_ident_part(class_name),
            sanitize_ident_part(getter_name)
        );

        let var_decl = Self::var_stmt(&var_name, self.create_step_initializer(step_id));

        let proxy_call = if is_static {
            // __step_var()
            Expr::Call(CallExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                callee: Callee::Expr(Self::ident_expr(&var_name)),
                args: vec![],
                type_args: None,
            })
        } else {
            // __step_var.call(this)
            Expr::Call(CallExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                callee: Callee::Expr(Self::member(Self::ident_expr(&var_name), "call")),
                args: vec![ExprOrSpread {
                    spread: None,
                    expr: Box::new(Expr::This(ThisExpr { span: DUMMY_SP })),
                }],
                type_args: None,
            })
        };

        let bool_prop = |key: &str, value: bool| {
            PropOrSpread::Prop(Box::new(Prop::KeyValue(KeyValueProp {
                key: PropName::Ident(IdentName::new(key.into(), DUMMY_SP)),
                value: Box::new(Expr::Lit(Lit::Bool(Bool {
                    span: DUMMY_SP,
                    value,
                }))),
            })))
        };

        let descriptor = Expr::Object(ObjectLit {
            span: DUMMY_SP,
            props: vec![
                PropOrSpread::Prop(Box::new(Prop::Method(MethodProp {
                    key: PropName::Ident(IdentName::new("get".into(), DUMMY_SP)),
                    function: Box::new(Function {
                        this_param: None,
                        params: vec![],
                        decorators: vec![],
                        span: DUMMY_SP,
                        ctxt: SyntaxContext::empty(),
                        body: Some(fn_body(
                            DUMMY_SP,
                            SyntaxContext::empty(),
                            vec![Stmt::Return(ReturnStmt {
                                span: DUMMY_SP,
                                arg: Some(Box::new(proxy_call)),
                            })],
                        )),
                        is_generator: false,
                        is_async: false,
                        type_params: None,
                        return_type: None,
                    }),
                }))),
                bool_prop("configurable", true),
                bool_prop("enumerable", false),
            ],
        });

        let target = if is_static {
            Self::ident_expr(class_ref)
        } else {
            Self::member(Self::ident_expr(class_ref), "prototype")
        };

        let define_property_call = Stmt::Expr(ExprStmt {
            span: DUMMY_SP,
            expr: Box::new(Expr::Call(CallExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                callee: Callee::Expr(Self::member(Self::ident_expr("Object"), "defineProperty")),
                args: vec![
                    ExprOrSpread {
                        spread: None,
                        expr: target,
                    },
                    ExprOrSpread {
                        spread: None,
                        expr: Self::str_lit(getter_name),
                    },
                    ExprOrSpread {
                        spread: None,
                        expr: Box::new(descriptor),
                    },
                ],
                type_args: None,
            })),
        });

        vec![var_decl, define_property_call]
    }

    /// `class_ref.method.workflowId = "workflow_id"`
    fn build_static_workflow_id_assignment(
        &self,
        class_ref: &str,
        method_name: &str,
        workflow_id: &str,
    ) -> Stmt {
        Self::assign_stmt(
            *Self::member(
                Self::member(Self::ident_expr(class_ref), method_name),
                "workflowId",
            ),
            *Self::str_lit(workflow_id),
        )
    }

    /// Workflow mode: `globalThis.__private_workflows.set("workflow_id", class_ref.method)`
    fn build_static_workflow_registration(
        &self,
        class_ref: &str,
        method_name: &str,
        workflow_id: &str,
    ) -> Stmt {
        Stmt::Expr(ExprStmt {
            span: DUMMY_SP,
            expr: Box::new(Expr::Call(CallExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                callee: Callee::Expr(Self::member(
                    Self::member(Self::ident_expr("globalThis"), "__private_workflows"),
                    "set",
                )),
                args: vec![
                    ExprOrSpread {
                        spread: None,
                        expr: Self::str_lit(workflow_id),
                    },
                    ExprOrSpread {
                        spread: None,
                        expr: Self::member(Self::ident_expr(class_ref), method_name),
                    },
                ],
                type_args: None,
            })),
        })
    }

    /// Remove and return the entries of `entries` whose class (selected by
    /// `class_of`) is `class_name`, preserving the order of the rest.
    fn drain_class_entries<T>(
        entries: &mut Vec<T>,
        class_name: &str,
        class_of: impl Fn(&T) -> &str,
    ) -> Vec<T> {
        let (taken, kept): (Vec<T>, Vec<T>) = std::mem::take(entries)
            .into_iter()
            .partition(|entry| class_of(entry) == class_name);
        *entries = kept;
        taken
    }

    /// Build the statements that register everything recorded for
    /// `class_name` while visiting its body, referring to the class as
    /// `class_ref`. The recorded entries are consumed so the module-level
    /// emission in `visit_mut_program` does not register them a second time.
    ///
    /// The statements are meant to run inside a scope of their own (the class
    /// expression's registration IIFE), so the registry lookups are hoisted
    /// once per registry rather than repeated per registration as the
    /// module-level IIFEs do:
    ///
    /// ```js
    /// var __wf_sym = Symbol.for("@workflow/core//registeredSteps"),
    ///     __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map()), __wf_fn;
    /// __wf_fn = __wf_cls.prototype["run"];
    /// __wf_reg.set("step//...//Foo#run", __wf_fn);
    /// __wf_fn.stepId = "step//...//Foo#run";
    /// Object.defineProperty(__wf_fn, "name", { value: "run", configurable: true });
    /// var __wf_cls_sym = Symbol.for("workflow-class-registry"),
    ///     __wf_cls_reg = globalThis[__wf_cls_sym] || (globalThis[__wf_cls_sym] = new Map());
    /// __wf_cls_reg.set("class//...//Foo", __wf_cls);
    /// Object.defineProperty(__wf_cls, "classId", { ... });
    /// ```
    ///
    /// The statement order mirrors the module-level emission: step
    /// registrations (or, in workflow mode, proxy assignments for the stripped
    /// methods), getters, custom serialization, then workflow methods.
    fn build_class_registration_stmts(&mut self, class_name: &str, class_ref: &str) -> Vec<Stmt> {
        let mut stmts = Vec::new();

        let static_steps = Self::drain_class_entries(
            &mut self.static_method_step_registrations,
            class_name,
            |(cn, ..)| cn,
        );
        let instance_steps = Self::drain_class_entries(
            &mut self.instance_method_step_registrations,
            class_name,
            |(cn, ..)| cn,
        );
        let instance_getters = Self::drain_class_entries(
            &mut self.instance_getter_step_registrations,
            class_name,
            |(cn, ..)| cn,
        );
        let static_getters = Self::drain_class_entries(
            &mut self.static_getter_step_registrations,
            class_name,
            |(cn, ..)| cn,
        );
        let static_strips = Self::drain_class_entries(
            &mut self.static_step_methods_to_strip,
            class_name,
            |(cn, ..)| cn,
        );
        let instance_strips = Self::drain_class_entries(
            &mut self.instance_step_methods_to_strip,
            class_name,
            |(cn, ..)| cn,
        );
        let instance_getter_strips = Self::drain_class_entries(
            &mut self.instance_getter_steps_to_strip,
            class_name,
            |(cn, ..)| cn,
        );
        let static_getter_strips = Self::drain_class_entries(
            &mut self.static_getter_steps_to_strip,
            class_name,
            |(cn, ..)| cn,
        );
        let workflows = Self::drain_class_entries(
            &mut self.static_method_workflow_registrations,
            class_name,
            |(cn, ..)| cn,
        );
        let needs_serialization = self.classes_needing_serialization.remove(class_name);
        if needs_serialization {
            // The module-level pass snapshots `classes_needing_serialization`
            // for the manifest after traversal; this class is consumed before
            // then, so record it directly.
            self.classes_for_manifest.insert(class_name.to_string());
        }

        let cls = Self::ident_expr(class_ref);
        let proto = || Self::member(Self::ident_expr(class_ref), "prototype");

        match self.mode {
            TransformMode::Step => {
                // (fn reference, step id, name to stamp on the function)
                let mut steps: Vec<(Box<Expr>, &str, &str)> = Vec::new();
                for (_, method, step_id, _) in &static_steps {
                    steps.push((Self::member(cls.clone(), method), step_id, method));
                }
                for (_, method, step_id, _) in &instance_steps {
                    steps.push((Self::computed_member(proto(), method), step_id, method));
                }
                for (_, getter, step_id, _) in &instance_getters {
                    steps.push((Box::new(Self::getter_ref(proto(), getter)), step_id, getter));
                }
                for (_, getter, step_id, _) in &static_getters {
                    steps.push((
                        Box::new(Self::getter_ref(cls.clone(), getter)),
                        step_id,
                        getter,
                    ));
                }

                if !steps.is_empty() {
                    stmts.push(Self::registry_lookup_stmt(
                        "__wf_sym",
                        "__wf_reg",
                        STEP_REGISTRY_KEY,
                        &["__wf_fn"],
                    ));
                    let fn_var = Self::ident_expr("__wf_fn");
                    for (fn_ref, step_id, fn_name) in steps {
                        // __wf_fn = <fn_ref>;
                        stmts.push(Stmt::Expr(ExprStmt {
                            span: DUMMY_SP,
                            expr: Box::new(Expr::Assign(AssignExpr {
                                span: DUMMY_SP,
                                op: AssignOp::Assign,
                                left: AssignTarget::Simple(SimpleAssignTarget::Ident(
                                    BindingIdent {
                                        id: Self::ident("__wf_fn"),
                                        type_ann: None,
                                    },
                                )),
                                right: fn_ref,
                            })),
                        }));
                        stmts.extend(Self::step_registration_stmts(
                            "__wf_reg",
                            &fn_var,
                            &Self::str_lit(step_id),
                            fn_name,
                        ));
                    }
                }
            }
            TransformMode::Workflow => {
                for (_, method, step_id) in &static_strips {
                    stmts.push(self.build_step_proxy_assignment(class_ref, method, step_id, true));
                }
                for (_, method, step_id) in &instance_strips {
                    stmts.push(self.build_step_proxy_assignment(class_ref, method, step_id, false));
                }
                for (_, getter, step_id) in &instance_getter_strips {
                    stmts.extend(self.build_getter_step_definition(
                        class_ref, class_name, getter, step_id, false,
                    ));
                }
                for (_, getter, step_id) in &static_getter_strips {
                    stmts.extend(self.build_getter_step_definition(
                        class_ref, class_name, getter, step_id, true,
                    ));
                }
            }
            TransformMode::Detect => return stmts,
        }

        if needs_serialization {
            stmts.push(Self::registry_lookup_stmt(
                "__wf_cls_sym",
                "__wf_cls_reg",
                CLASS_REGISTRY_KEY,
                &[],
            ));
            stmts.extend(Self::class_registration_stmts(
                "__wf_cls_reg",
                &cls,
                &Self::str_lit(&self.class_id_for(class_name)),
            ));
        }

        for (_, method, workflow_id, _) in &workflows {
            stmts.push(self.build_static_workflow_id_assignment(class_ref, method, workflow_id));
            if matches!(self.mode, TransformMode::Workflow) {
                stmts.push(self.build_static_workflow_registration(class_ref, method, workflow_id));
            }
        }

        stmts
    }

    /// Wrap a class expression that needs registration code in an IIFE that
    /// receives the class, runs the registrations, and returns it:
    ///
    /// ```js
    /// var Foo = class { async run() { "use step"; } };
    /// // becomes
    /// var Foo = (function(__wf_cls) {
    ///     (function(__wf_fn, __wf_id) { ... })(__wf_cls.prototype["run"], "step//...//Foo#run");
    ///     return __wf_cls;
    /// })(class { async run() { ... } });
    /// ```
    ///
    /// The IIFE closes over the class value itself, so the registration does
    /// not depend on the class being reachable through a module-scope binding.
    /// This makes every position a class expression can appear in work the
    /// same way: `exports.Foo = class {}`, `{ Foo: class {} }`,
    /// `var A = class {}, B = class {}`, `foo(class Named {})`, etc.
    ///
    /// Leaves the expression untouched when nothing was recorded for the class.
    fn wrap_class_expr_with_registrations(&mut self, expr: &mut Expr, pending: PendingClassExpr) {
        let PendingClassExpr {
            name: class_name,
            ident_to_insert,
            name_to_define,
            ..
        } = pending;

        let stmts = self.build_class_registration_stmts(&class_name, CLASS_EXPR_IIFE_PARAM);
        if stmts.is_empty() {
            return;
        }

        let Expr::Class(mut class_expr) =
            std::mem::replace(expr, Expr::Invalid(Invalid { span: DUMMY_SP }))
        else {
            unreachable!("wrap_class_expr_with_registrations is only called on class expressions");
        };
        self.registered_class_expr_spans
            .insert(class_expr.class.span);

        let mut body = Vec::with_capacity(stmts.len() + 2);

        if class_expr.ident.is_none() {
            // `var Foo = class {}` -> `var Foo = (...)(class Foo {})`.
            // Passing the class as a call argument defeats the `.name`
            // inference the original assignment provided, so make the name
            // explicit. This mirrors `var Foo = class Foo {}`, which is
            // behaviorally equivalent for typical class usage.
            if let Some(name) = ident_to_insert {
                class_expr.ident = Some(Self::ident(&name));
            }
            // The name came from a property key (`exports.Foo = class {}`,
            // `{ Foo: class {} }`). Introducing `Foo` as the class's own
            // binding could shadow an unrelated outer `Foo` referenced from
            // the class body, so set `.name` at runtime instead.
            if let Some(name) = name_to_define {
                body.push(Self::define_name_stmt(CLASS_EXPR_IIFE_PARAM, &name));
            }
        }

        body.extend(stmts);
        body.push(Stmt::Return(ReturnStmt {
            span: DUMMY_SP,
            arg: Some(Self::ident_expr(CLASS_EXPR_IIFE_PARAM)),
        }));

        let iife = Expr::Fn(FnExpr {
            ident: None,
            function: Box::new(Function {
                this_param: None,
                params: vec![Param {
                    span: DUMMY_SP,
                    decorators: vec![],
                    pat: Pat::Ident(BindingIdent {
                        id: Self::ident(CLASS_EXPR_IIFE_PARAM),
                        type_ann: None,
                    }),
                }],
                decorators: vec![],
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                body: Some(fn_body(DUMMY_SP, SyntaxContext::empty(), body)),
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
}

impl VisitMut for StepTransform {
    fn visit_mut_program(&mut self, program: &mut Program) {
        if self.mode == TransformMode::Step && ExplicitTildeStepDetector::detect(program) {
            self.reserved_step_names = self.step_name_reservations(program);
        }

        let has_nested_steps = matches!(self.mode, TransformMode::Workflow | TransformMode::Detect)
            && NestedStepDetector::detect(program);

        if self.mode == TransformMode::Workflow && has_nested_steps {
            self.step_mode_step_names = self.step_names_from_step_mode(program);
            // Reserve every name step mode uses, so a step that only workflow
            // mode names can't take one of them.
            self.claimed_step_names
                .extend(self.step_mode_step_names.values().cloned());
        }

        // Detect mode does not rewrite nested functions, so use step mode's
        // completed metadata as the authoritative source when nested steps are
        // present. This keeps discovery manifests aligned with the step and
        // workflow transforms without teaching every Detect branch to repeat
        // the naming walk.
        let detect_step_mode = if self.mode == TransformMode::Detect && has_nested_steps {
            Some(self.step_mode_prepass(program))
        } else {
            None
        };

        // First pass: collect step functions
        program.visit_mut_children_with(self);

        if let Some(step_mode) = detect_step_mode {
            self.step_function_names = step_mode.step_function_names;
            self.nested_step_local_names = step_mode.nested_step_local_names;
            self.nested_step_full_names = step_mode.nested_step_full_names;
            self.module_level_step_names = step_mode.module_level_step_names;
            self.object_property_workflow_conversions =
                step_mode.object_property_workflow_conversions;
        }

        // Preserve class names for manifest before they get drained during
        // registration. Class expressions were already drained (and recorded)
        // while wrapping them in their registration IIFE, so extend rather
        // than replace.
        self.classes_for_manifest
            .extend(self.classes_needing_serialization.iter().cloned());

        // Add necessary imports and registrations
        match program {
            Program::Module(module) => {
                // All registrations are now inlined (no imports needed).

                // Add hoisted object property functions and registration calls at the end for step
                // mode
                if matches!(self.mode, TransformMode::Step) {
                    // Calculate insertion position once before any hoisting
                    let initial_insert_pos = module
                        .body
                        .iter()
                        .position(|item| {
                            !matches!(item, ModuleItem::ModuleDecl(ModuleDecl::Import(_)))
                        })
                        .unwrap_or(0);
                    let mut current_insert_pos = initial_insert_pos;

                    // Process nested step functions FIRST (they typically appear earlier in source)
                    let nested_functions: Vec<_> = std::mem::take(&mut self.nested_step_functions);

                    for (
                        fn_name,
                        mut fn_expr,
                        span,
                        closure_vars,
                        was_arrow,
                        parent_workflow_name,
                        references_lexical_this,
                    ) in nested_functions
                    {
                        // `fn_name` is the local name claimed at discovery (see
                        // `push_nested_step_function`), possibly with a `~N` suffix.
                        let local_name = fn_name.clone();
                        let step_fn_name = if parent_workflow_name.is_empty() {
                            fn_name.clone()
                        } else {
                            format!("{}/{}", parent_workflow_name, fn_name)
                        };
                        // Generate hoisted name including parent workflow function name
                        let hoisted_name =
                            self.claim_hoisted_step_binding(&if parent_workflow_name.is_empty() {
                                local_name
                            } else {
                                format!("{}${}", parent_workflow_name, local_name)
                            });
                        // If there are closure variables, add destructuring as first statement
                        if !closure_vars.is_empty()
                            && let Some(body) = &mut fn_expr.function.body {
                                // First, normalize the SyntaxContext of closure variable references
                                // in the body This ensures they match the identifiers we create in
                                // the destructuring pattern
                                ClosureVariableNormalizer::normalize_function_body(
                                    &closure_vars,
                                    body,
                                );

                                // Create destructuring statement using inline IIFE:
                                // const { var1, var2 } = (function() { ... })();
                                let closure_destructure =
                                    Stmt::Decl(Decl::Var(Box::new(VarDecl {
                                        span: DUMMY_SP,
                                        ctxt: SyntaxContext::empty(),
                                        kind: VarDeclKind::Const,
                                        decls: vec![VarDeclarator {
                                            span: DUMMY_SP,
                                            name: Pat::Object(ObjectPat {
                                                span: DUMMY_SP,
                                                props: closure_vars
                                                    .iter()
                                                    .map(|var_name| {
                                                        ObjectPatProp::Assign(AssignPatProp {
                                                            span: DUMMY_SP,
                                                            key: BindingIdent {
                                                                id: Ident::new(
                                                                    var_name.clone().into(),
                                                                    DUMMY_SP,
                                                                    SyntaxContext::empty(),
                                                                ),
                                                                type_ann: None,
                                                            },
                                                            value: None,
                                                        })
                                                    })
                                                    .collect(),
                                                optional: false,
                                                type_ann: None,
                                            }),
                                            init: Some(Box::new(
                                                self.create_inline_get_closure_vars(),
                                            )),
                                            definite: false,
                                        }],
                                        declare: false,
                                    })));

                                // Prepend to function body
                                body.stmts.insert(0, closure_destructure);
                            }

                        // Create the appropriate hoisted declaration based on original function
                        // type.
                        //
                        // If the original arrow body referenced lexical `this`, we
                        // hoist as a regular `function` (not an arrow) so that the
                        // workflow runtime's `stepFn.apply(thisVal, args)` can
                        // rebind `this` to the value captured at call time.
                        let hoisted_decl = if was_arrow && !references_lexical_this {
                            // Convert back to arrow function: var name = async () => { ... };
                            let arrow_expr = self.convert_fn_expr_to_arrow(&fn_expr);
                            ModuleItem::Stmt(Stmt::Decl(Decl::Var(Box::new(VarDecl {
                                span: DUMMY_SP,
                                ctxt: SyntaxContext::empty(),
                                kind: VarDeclKind::Var,
                                decls: vec![VarDeclarator {
                                    span: DUMMY_SP,
                                    name: Pat::Ident(BindingIdent {
                                        id: Ident::new(
                                            hoisted_name.clone().into(),
                                            DUMMY_SP,
                                            SyntaxContext::empty(),
                                        ),
                                        type_ann: None,
                                    }),
                                    init: Some(Box::new(Expr::Arrow(arrow_expr))),
                                    definite: false,
                                }],
                                declare: false,
                            }))))
                        } else {
                            // Keep as function declaration: async function name() { ... }
                            ModuleItem::Stmt(Stmt::Decl(Decl::Fn(FnDecl {
                                ident: Ident::new(
                                    hoisted_name.clone().into(),
                                    DUMMY_SP,
                                    SyntaxContext::empty(),
                                ),
                                function: fn_expr.function,
                                declare: false,
                            })))
                        };

                        // Insert at current position and increment for next iteration
                        module.body.insert(current_insert_pos, hoisted_decl);
                        current_insert_pos += 1;

                        // Create a registration call or stepId assignment with parent workflow name
                        // in the step ID
                        let step_id = self.create_id(Some(&step_fn_name), span, false);

                        // Insert inline IIFE registration right after the hoisted declaration
                        let registration_stmt = {
                            let fn_ref = Expr::Ident(Ident::new(
                                hoisted_name.clone().into(),
                                DUMMY_SP,
                                SyntaxContext::empty(),
                            ));
                            self.create_inline_step_registration(&step_id, fn_ref, &hoisted_name)
                        };
                        module
                            .body
                            .insert(current_insert_pos, ModuleItem::Stmt(registration_stmt));
                        current_insert_pos += 1;
                    }

                    // Then process object property step functions (they typically appear later)
                    // Collect hoisting information before the loop
                    let object_property_steps: Vec<_> =
                        std::mem::take(&mut self.object_property_step_functions);
                    let hoisting_info: Vec<_> = object_property_steps
                        .iter()
                        .map(
                            |(parent_var, prop_name, fn_expr, _span, workflow_name, _was_arrow)| {
                                let hoist_var_name = self.object_property_step_binding(
                                    workflow_name,
                                    parent_var,
                                    prop_name,
                                );
                                let wf_name = if workflow_name.is_empty() {
                                    None
                                } else {
                                    Some(workflow_name.as_str())
                                };
                                let step_id = self.create_object_property_id(
                                    parent_var, prop_name, false, wf_name,
                                );
                                (hoist_var_name, fn_expr.clone(), step_id)
                            },
                        )
                        .collect();

                    for (hoist_var_name, fn_expr, step_id) in hoisting_info {
                        // Create a var declaration for the hoisted function
                        // Using function expression (not arrow) to preserve `this` binding
                        let hoisted_decl =
                            ModuleItem::Stmt(Stmt::Decl(Decl::Var(Box::new(VarDecl {
                                span: DUMMY_SP,
                                ctxt: SyntaxContext::empty(),
                                kind: VarDeclKind::Var,
                                decls: vec![VarDeclarator {
                                    span: DUMMY_SP,
                                    name: Pat::Ident(BindingIdent {
                                        id: Ident::new(
                                            hoist_var_name.clone().into(),
                                            DUMMY_SP,
                                            SyntaxContext::empty(),
                                        ),
                                        type_ann: None,
                                    }),
                                    init: Some(Box::new(Expr::Fn(fn_expr))),
                                    definite: false,
                                }],
                                declare: false,
                            }))));

                        // Insert at current position and increment for next iteration
                        module.body.insert(current_insert_pos, hoisted_decl);
                        current_insert_pos += 1;

                        // Insert inline IIFE registration right after the hoisted declaration
                        let registration_stmt = {
                            let fn_ref = Expr::Ident(Ident::new(
                                hoist_var_name.clone().into(),
                                DUMMY_SP,
                                SyntaxContext::empty(),
                            ));
                            self.create_inline_step_registration(&step_id, fn_ref, &hoist_var_name)
                        };
                        module
                            .body
                            .insert(current_insert_pos, ModuleItem::Stmt(registration_stmt));
                        current_insert_pos += 1;
                    }

                    // Add class registrations for class declarations. Class *expressions*
                    // register themselves inline (see `wrap_class_expr_with_registrations`)
                    // and have already been drained from these lists.

                    // Static method step registrations (inline IIFE)
                    let static_step_regs: Vec<_> =
                        std::mem::take(&mut self.static_method_step_registrations);
                    for (class_name, method_name, step_id, _span) in static_step_regs {
                        let stmt = self.build_static_step_registration(
                            &class_name,
                            &method_name,
                            &step_id,
                        );
                        module.body.push(ModuleItem::Stmt(stmt));
                    }

                    // Instance method step registrations: ClassName.prototype["methodName"]
                    let instance_step_regs: Vec<_> =
                        std::mem::take(&mut self.instance_method_step_registrations);
                    for (class_name, method_name, step_id, _span) in instance_step_regs {
                        let stmt = self.build_instance_step_registration(
                            &class_name,
                            &method_name,
                            &step_id,
                        );
                        module.body.push(ModuleItem::Stmt(stmt));
                    }

                    // Getter step registrations:
                    // Object.getOwnPropertyDescriptor(ClassName.prototype | ClassName,
                    // "getterName").get
                    let instance_getter_regs: Vec<_> =
                        std::mem::take(&mut self.instance_getter_step_registrations);
                    for (class_name, getter_name, step_id, _span) in instance_getter_regs {
                        let stmt = self.build_getter_step_registration(
                            &class_name,
                            &getter_name,
                            &step_id,
                            false,
                        );
                        module.body.push(ModuleItem::Stmt(stmt));
                    }
                    let static_getter_regs: Vec<_> =
                        std::mem::take(&mut self.static_getter_step_registrations);
                    for (class_name, getter_name, step_id, _span) in static_getter_regs {
                        let stmt = self.build_getter_step_registration(
                            &class_name,
                            &getter_name,
                            &step_id,
                            true,
                        );
                        module.body.push(ModuleItem::Stmt(stmt));
                    }

                    // Class serialization registrations (inline IIFE, no import needed).
                    // Sort for deterministic output ordering.
                    let mut sorted_classes: Vec<_> =
                        self.classes_needing_serialization.drain().collect();
                    sorted_classes.sort();
                    for class_name in sorted_classes {
                        let stmt =
                            self.create_class_serialization_registration(&class_name, &class_name);
                        module.body.push(ModuleItem::Stmt(stmt));
                    }
                }

                // Hoist getter workflow proxy vars for object literal getters (workflow mode)
                // These must be inserted before the code that references them
                if matches!(self.mode, TransformMode::Workflow)
                    && !self.getter_workflow_proxy_hoists.is_empty()
                {
                    let insert_pos = module
                        .body
                        .iter()
                        .position(|item| {
                            !matches!(item, ModuleItem::ModuleDecl(ModuleDecl::Import(_)))
                        })
                        .unwrap_or(0);

                    let proxy_hoists: Vec<_> =
                        std::mem::take(&mut self.getter_workflow_proxy_hoists);
                    for (offset, (var_name, step_id)) in proxy_hoists.into_iter().enumerate() {
                        let step_proxy = self.create_step_initializer(&step_id);
                        let var_decl = ModuleItem::Stmt(Stmt::Decl(Decl::Var(Box::new(VarDecl {
                            span: DUMMY_SP,
                            ctxt: SyntaxContext::empty(),
                            kind: VarDeclKind::Var,
                            declare: false,
                            decls: vec![VarDeclarator {
                                span: DUMMY_SP,
                                name: Pat::Ident(BindingIdent {
                                    id: Ident::new(
                                        var_name.into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    ),
                                    type_ann: None,
                                }),
                                init: Some(Box::new(step_proxy)),
                                definite: false,
                            }],
                        }))));
                        module.body.insert(insert_pos + offset, var_decl);
                    }
                }

                // Workflow mode: the "use step" methods of class declarations were
                // stripped from the class body; reattach them as step proxies. Class
                // expressions did this inline (see `wrap_class_expr_with_registrations`).
                if matches!(self.mode, TransformMode::Workflow) {
                    let static_strips: Vec<_> =
                        std::mem::take(&mut self.static_step_methods_to_strip);
                    for (class_name, method_name, step_id) in static_strips {
                        // ClassName.methodName = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step_id")
                        let stmt = self.build_step_proxy_assignment(
                            &class_name,
                            &method_name,
                            &step_id,
                            true,
                        );
                        module.body.push(ModuleItem::Stmt(stmt));
                    }

                    let instance_strips: Vec<_> =
                        std::mem::take(&mut self.instance_step_methods_to_strip);
                    for (class_name, method_name, step_id) in instance_strips {
                        // ClassName.prototype["methodName"] = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("step_id")
                        let stmt = self.build_step_proxy_assignment(
                            &class_name,
                            &method_name,
                            &step_id,
                            false,
                        );
                        module.body.push(ModuleItem::Stmt(stmt));
                    }

                    // Stripped getter steps are redefined via Object.defineProperty
                    let getter_strips: Vec<_> =
                        std::mem::take(&mut self.instance_getter_steps_to_strip);
                    for (class_name, getter_name, step_id) in getter_strips {
                        let stmts = self.build_getter_step_definition(
                            &class_name,
                            &class_name,
                            &getter_name,
                            &step_id,
                            false,
                        );
                        module.body.extend(stmts.into_iter().map(ModuleItem::Stmt));
                    }
                    let static_getter_strips: Vec<_> =
                        std::mem::take(&mut self.static_getter_steps_to_strip);
                    for (class_name, getter_name, step_id) in static_getter_strips {
                        let stmts = self.build_getter_step_definition(
                            &class_name,
                            &class_name,
                            &getter_name,
                            &step_id,
                            true,
                        );
                        module.body.extend(stmts.into_iter().map(ModuleItem::Stmt));
                    }

                    // Class serialization registrations (same as step mode).
                    // Sort for deterministic output ordering.
                    let mut sorted_classes: Vec<_> =
                        self.classes_needing_serialization.drain().collect();
                    sorted_classes.sort();
                    for class_name in sorted_classes {
                        let stmt =
                            self.create_class_serialization_registration(&class_name, &class_name);
                        module.body.push(ModuleItem::Stmt(stmt));
                    }
                }

                // Static method workflow registrations: `ClassName.method.workflowId = "..."`
                // in both modes, plus `globalThis.__private_workflows.set(...)` in workflow mode.
                if !matches!(self.mode, TransformMode::Detect) {
                    let workflow_regs: Vec<_> = std::mem::take(&mut self
                        .static_method_workflow_registrations);
                    for (class_name, method_name, workflow_id, _span) in workflow_regs {
                        let stmt = self.build_static_workflow_id_assignment(
                            &class_name,
                            &method_name,
                            &workflow_id,
                        );
                        module.body.push(ModuleItem::Stmt(stmt));
                        if matches!(self.mode, TransformMode::Workflow) {
                            let stmt = self.build_static_workflow_registration(
                                &class_name,
                                &method_name,
                                &workflow_id,
                            );
                            module.body.push(ModuleItem::Stmt(stmt));
                        }
                    }
                }

                // Note: workflowId assignments are now handled in visit_mut_module_items

                // Run dead-code elimination after nested step functions have
                // been hoisted to the module top level. Running DCE earlier
                // (e.g. inside `visit_mut_module_items`) would incorrectly
                // strip imports referenced only by hoisted step bodies — such
                // as a step nested inside a workflow function that references
                // a module-level import.
                self.remove_dead_code(&mut module.body);

                // Add metadata comment at the beginning of the file
                let metadata_comment = self.generate_metadata_comment();
                if !metadata_comment.is_empty() {
                    // Insert the metadata as a string literal expression statement
                    // This will appear as a comment-like string in the output
                    let insert_position = module
                        .body
                        .iter()
                        .position(|item| {
                            !matches!(item, ModuleItem::ModuleDecl(ModuleDecl::Import(_)))
                        })
                        .unwrap_or(0);

                    module.body.insert(
                        insert_position,
                        ModuleItem::Stmt(Stmt::Expr(ExprStmt {
                            span: DUMMY_SP,
                            expr: Box::new(Expr::Lit(Lit::Str(Str {
                                span: DUMMY_SP,
                                value: metadata_comment.clone().into(),
                                raw: Some(metadata_comment.into()),
                            }))),
                        })),
                    );
                }
            }
            Program::Script(script) => {
                // For scripts, we need to convert to module if we have step or workflow functions
                if !self.step_function_names.is_empty() || !self.workflow_function_names.is_empty()
                {
                    let mut module_items = Vec::new();

                    // All registrations are now inlined (no imports needed).

                    // Convert script statements to module items
                    for stmt in &script.body {
                        module_items.push(ModuleItem::Stmt(stmt.clone()));
                    }

                    // Add class serialization registrations for step mode (Script case)
                    if matches!(self.mode, TransformMode::Step) {
                        let mut sorted_classes: Vec<_> =
                            self.classes_needing_serialization.drain().collect();
                        sorted_classes.sort();
                        for class_name in sorted_classes {
                            let registration_call = self
                                .create_class_serialization_registration(&class_name, &class_name);
                            module_items.push(ModuleItem::Stmt(registration_call));
                        }
                    }

                    // Note: workflowId assignments are now handled in visit_mut_module_items

                    // Add metadata comment at the beginning of the module
                    let metadata_comment = self.generate_metadata_comment();
                    if !metadata_comment.is_empty() {
                        // Find position after imports
                        let insert_position = module_items
                            .iter()
                            .position(|item| {
                                !matches!(item, ModuleItem::ModuleDecl(ModuleDecl::Import(_)))
                            })
                            .unwrap_or(0);

                        module_items.insert(
                            insert_position,
                            ModuleItem::Stmt(Stmt::Expr(ExprStmt {
                                span: DUMMY_SP,
                                expr: Box::new(Expr::Lit(Lit::Str(Str {
                                    span: DUMMY_SP,
                                    value: metadata_comment.clone().into(),
                                    raw: Some(metadata_comment.into()),
                                }))),
                            })),
                        );
                    }

                    // Replace program with module
                    *program = Program::Module(Module {
                        span: script.span,
                        body: module_items,
                        shebang: script.shebang.clone(),
                    });
                }
            }
        }
    }

    fn visit_mut_function(&mut self, function: &mut Function) {
        let has_step_directive = self.has_use_step_directive(&function.body);
        let has_workflow_directive = self.has_use_workflow_directive(&function.body);

        // Set context for forbidden expression checking
        let old_in_step = self.in_step_function;
        let old_in_workflow = self.in_workflow_function;
        let old_workflow_name = self.current_workflow_function_name.clone();
        let old_in_module = self.in_module_level;

        if has_step_directive {
            self.in_step_function = true;
        }
        if has_workflow_directive {
            self.in_workflow_function = true;
        }
        self.in_module_level = false;

        // Visit children
        function.visit_mut_children_with(self);

        // Restore context
        self.in_step_function = old_in_step;
        self.in_workflow_function = old_in_workflow;
        self.current_workflow_function_name = old_workflow_name;
        self.in_module_level = old_in_module;
    }

    // Object-literal getters and setters are not functions here (see `compat`).
    fn visit_mut_getter_prop(&mut self, getter: &mut GetterProp) {
        visit_mut_getter_children(getter, self);
    }

    fn visit_mut_setter_prop(&mut self, setter: &mut SetterProp) {
        visit_mut_setter_children(setter, self);
    }

    fn visit_mut_arrow_expr(&mut self, arrow: &mut ArrowExpr) {
        let has_step_directive = self.has_use_step_directive_arrow(&arrow.body);
        let has_workflow_directive = self.has_use_workflow_directive_arrow(&arrow.body);

        // Set context for forbidden expression checking
        let old_in_step = self.in_step_function;
        let old_in_workflow = self.in_workflow_function;
        let old_workflow_name = self.current_workflow_function_name.clone();
        let old_in_module = self.in_module_level;

        if has_step_directive {
            self.in_step_function = true;
        }
        if has_workflow_directive {
            self.in_workflow_function = true;
        }
        self.in_module_level = false;

        // Visit children
        arrow.visit_mut_children_with(self);

        // Restore context
        self.in_step_function = old_in_step;
        self.in_workflow_function = old_in_workflow;
        self.current_workflow_function_name = old_workflow_name;
        self.in_module_level = old_in_module;
    }

    // Forbidden-expression check for `super` inside step/workflow bodies.
    //
    // Note: corresponding checks for `this` and `arguments` were removed
    // because they were dead in practice (the `'use step'` / `'use workflow'`
    // directives are stripped during the module-level traversal before this
    // visitor runs over function bodies, so `in_step_function` /
    // `in_workflow_function` are never observed as `true` here for those
    // expressions). The existing `step-with-this-arguments-super` fixture
    // documents that `this`, `arguments`, and `super` are allowed in step
    // bodies. `super` is left flagged here for now — the same caveat applies
    // — but the wording in `spec.md` reflects the actual runtime behavior
    // for the other two.
    fn visit_mut_super(&mut self, sup: &mut Super) {
        if self.in_step_function {
            emit_error(WorkflowErrorKind::ForbiddenExpression {
                span: sup.span,
                expr: "super",
                directive: "use step",
            });
        } else if self.in_workflow_function {
            emit_error(WorkflowErrorKind::ForbiddenExpression {
                span: sup.span,
                expr: "super",
                directive: "use workflow",
            });
        }
    }

    // Track when we're in a callee position
    fn visit_mut_callee(&mut self, callee: &mut Callee) {
        let old_in_callee = self.in_callee;
        self.in_callee = true;
        callee.visit_mut_children_with(self);
        self.in_callee = old_in_callee;
    }

    fn visit_mut_module_items(&mut self, items: &mut Vec<ModuleItem>) {
        // Collect all declared identifiers to avoid naming collisions
        self.collect_declared_identifiers(items);

        // Collect module-level imports first
        for item in items.iter() {
            if let ModuleItem::ModuleDecl(ModuleDecl::Import(import_decl)) = item {
                for specifier in &import_decl.specifiers {
                    match specifier {
                        ImportSpecifier::Named(named) => {
                            self.module_imports.insert(named.local.sym.to_string());
                        }
                        ImportSpecifier::Default(default) => {
                            self.module_imports.insert(default.local.sym.to_string());
                        }
                        ImportSpecifier::Namespace(namespace) => {
                            self.module_imports.insert(namespace.local.sym.to_string());
                        }
                    }
                }
            }
        }

        // Check for file-level directives
        self.has_file_step_directive = self.check_module_directive(items);
        self.has_file_workflow_directive = self.check_module_workflow_directive(items);

        // Remove file-level directive if present
        if !items.is_empty()
            && let ModuleItem::Stmt(Stmt::Expr(ExprStmt { expr, .. })) = &items[0]
                && let Expr::Lit(Lit::Str(Str { value, .. })) = &**expr {
                    let should_remove = match self.mode {
                        TransformMode::Step => value == "use step" || value == "use workflow",
                        TransformMode::Workflow => value == "use workflow",
                        TransformMode::Detect => false,
                    };
                    if should_remove {
                        items.remove(0);
                    }
                }

        // Process items and collect functions that need workflowId assignments
        let mut items_to_insert = Vec::new();

        for (i, item) in items.iter_mut().enumerate() {
            // Validate exports for file-level step directives.
            // Step files allow sync or async function exports but reject
            // non-function exports (constants, classes, re-exports) which
            // can pull Node-only code into the workflow/client bundles.
            if self.has_file_step_directive {
                match item {
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export)) => {
                        match &export.decl {
                            Decl::Fn(_) => {
                                // Sync or async function declarations are allowed
                            }
                            Decl::Var(var_decl) => {
                                for decl in &var_decl.decls {
                                    match &decl.init {
                                        Some(init) => match &**init {
                                            Expr::Fn(_) | Expr::Arrow(_) => {
                                                // Function/arrow expressions are allowed
                                            }
                                            _ => {
                                                emit_error(WorkflowErrorKind::InvalidExport {
                                                    span: export.span,
                                                    directive: "use step",
                                                });
                                            }
                                        },
                                        None => {
                                            // Uninitialized exports are not functions
                                            emit_error(WorkflowErrorKind::InvalidExport {
                                                span: export.span,
                                                directive: "use step",
                                            });
                                        }
                                    }
                                }
                            }
                            Decl::TsInterface(_)
                            | Decl::TsTypeAlias(_)
                            | Decl::TsEnum(_)
                            | Decl::TsModule(_) => {
                                // TypeScript declarations are okay
                            }
                            _ => {
                                emit_error(WorkflowErrorKind::InvalidExport {
                                    span: export.span,
                                    directive: "use step",
                                });
                            }
                        }
                    }
                    ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(named)) => {
                        // Re-exports (`export { x } from '...'`) are not allowed.
                        // Local named exports (`export { x }`) are also rejected
                        // because we cannot statically verify the binding is a function.
                        if named.src.is_some() || !named.specifiers.is_empty() {
                            emit_error(WorkflowErrorKind::InvalidExport {
                                span: named.span,
                                directive: "use step",
                            });
                        }
                    }
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(default)) => {
                        match &default.decl {
                            DefaultDecl::Fn(_) => {
                                // Sync or async function declarations are allowed
                            }
                            DefaultDecl::TsInterfaceDecl(_) => {
                                // TypeScript interface is okay
                            }
                            _ => {
                                emit_error(WorkflowErrorKind::InvalidExport {
                                    span: default.span,
                                    directive: "use step",
                                });
                            }
                        }
                    }
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(expr)) => {
                        match &*expr.expr {
                            Expr::Fn(_) | Expr::Arrow(_) => {
                                // Function/arrow expressions are allowed
                            }
                            _ => {
                                emit_error(WorkflowErrorKind::InvalidExport {
                                    span: expr.span,
                                    directive: "use step",
                                });
                            }
                        }
                    }
                    ModuleItem::ModuleDecl(ModuleDecl::ExportAll(export_all)) => {
                        emit_error(WorkflowErrorKind::InvalidExport {
                            span: export_all.span,
                            directive: "use step",
                        });
                    }
                    _ => {}
                }
            }

            // Validate exports for file-level workflow directives.
            // Workflow files require exported functions to be async.
            if self.has_file_workflow_directive {
                match item {
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export)) => {
                        match &export.decl {
                            Decl::Fn(fn_decl) => {
                                if !fn_decl.function.is_async {
                                    emit_error(WorkflowErrorKind::InvalidExport {
                                        span: export.span,
                                        directive: "use workflow",
                                    });
                                }
                            }
                            Decl::Var(var_decl) => {
                                // Check if any of the variable declarations contain non-async
                                // functions
                                for decl in &var_decl.decls {
                                    if let Some(init) = &decl.init {
                                        match &**init {
                                            Expr::Fn(fn_expr) => {
                                                if !fn_expr.function.is_async {
                                                    emit_error(WorkflowErrorKind::InvalidExport {
                                                        span: export.span,
                                                        directive: "use workflow",
                                                    });
                                                }
                                            }
                                            Expr::Arrow(arrow_expr) => {
                                                if !arrow_expr.is_async {
                                                    emit_error(WorkflowErrorKind::InvalidExport {
                                                        span: export.span,
                                                        directive: "use workflow",
                                                    });
                                                }
                                            }
                                            Expr::Lit(_) => {
                                                // Literals are not allowed
                                                emit_error(WorkflowErrorKind::InvalidExport {
                                                    span: export.span,
                                                    directive: "use workflow",
                                                });
                                            }
                                            _ => {
                                                // Other expressions might be okay if they resolve
                                                // to async functions but we can't easily check that
                                                // statically
                                            }
                                        }
                                    }
                                }
                            }
                            Decl::Class(_) => {
                                // Classes are not allowed
                                emit_error(WorkflowErrorKind::InvalidExport {
                                    span: export.span,
                                    directive: "use workflow",
                                });
                            }
                            Decl::TsInterface(_)
                            | Decl::TsTypeAlias(_)
                            | Decl::TsEnum(_)
                            | Decl::TsModule(_) => {
                                // TypeScript declarations are okay
                            }
                            Decl::Using(_) => {
                                emit_error(WorkflowErrorKind::InvalidExport {
                                    span: export.span,
                                    directive: "use workflow",
                                });
                            }
                        }
                    }
                    ModuleItem::ModuleDecl(ModuleDecl::ExportNamed(named)) => {
                        if named.src.is_some() {
                            // Re-exports are not allowed
                            emit_error(WorkflowErrorKind::InvalidExport {
                                span: named.span,
                                directive: "use workflow",
                            });
                        }
                    }
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(default)) => {
                        match &default.decl {
                            DefaultDecl::Fn(fn_expr) => {
                                if !fn_expr.function.is_async {
                                    emit_error(WorkflowErrorKind::InvalidExport {
                                        span: default.span,
                                        directive: "use workflow",
                                    });
                                }
                            }
                            DefaultDecl::Class(_) => {
                                emit_error(WorkflowErrorKind::InvalidExport {
                                    span: default.span,
                                    directive: "use workflow",
                                });
                            }
                            DefaultDecl::TsInterfaceDecl(_) => {
                                // TypeScript interface is okay
                            }
                        }
                    }
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(expr)) => {
                        match &*expr.expr {
                            Expr::Fn(fn_expr) => {
                                if !fn_expr.function.is_async {
                                    emit_error(WorkflowErrorKind::InvalidExport {
                                        span: expr.span,
                                        directive: "use workflow",
                                    });
                                }
                            }
                            Expr::Arrow(arrow_expr) => {
                                if !arrow_expr.is_async {
                                    emit_error(WorkflowErrorKind::InvalidExport {
                                        span: expr.span,
                                        directive: "use workflow",
                                    });
                                }
                            }
                            _ => {
                                // Other default exports are not allowed
                                emit_error(WorkflowErrorKind::InvalidExport {
                                    span: expr.span,
                                    directive: "use workflow",
                                });
                            }
                        }
                    }
                    ModuleItem::ModuleDecl(ModuleDecl::ExportAll(export_all)) => {
                        // export * from '...' is not allowed
                        emit_error(WorkflowErrorKind::InvalidExport {
                            span: export_all.span,
                            directive: "use workflow",
                        });
                    }
                    _ => {}
                }
            }

            item.visit_mut_with(self);

            // After visiting the item, check if we need to add a workflowId assignment
            // Add workflowId directly after the function declaration for all modes
            // In workflow mode, also add registration to __private_workflows map
            match item {
                ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export_decl)) => {
                    // Directly exported function/variable declaration
                    if let Decl::Fn(fn_decl) = &export_decl.decl {
                        let fn_name = fn_decl.ident.sym.to_string();
                        if self.workflow_function_names.contains(&fn_name) {
                            items_to_insert.push((
                                i + 1,
                                ModuleItem::Stmt(self.create_workflow_id_assignment(
                                    &fn_name,
                                    fn_decl.function.span,
                                )),
                            ));
                            // In workflow mode, also register the workflow function
                            if self.mode == TransformMode::Workflow {
                                items_to_insert.push((
                                    i + 1,
                                    ModuleItem::Stmt(self.create_workflow_registration(
                                        &fn_name,
                                        fn_decl.function.span,
                                    )),
                                ));
                            }
                        }
                    } else if let Decl::Var(var_decl) = &export_decl.decl {
                        for declarator in &var_decl.decls {
                            if let Pat::Ident(binding) = &declarator.name {
                                let name = binding.id.sym.to_string();
                                if self.workflow_function_names.contains(&name)
                                    && let Some(init) = &declarator.init {
                                        let span = match &**init {
                                            Expr::Fn(fn_expr) => fn_expr.function.span,
                                            Expr::Arrow(arrow_expr) => arrow_expr.span,
                                            _ => declarator.span,
                                        };
                                        items_to_insert.push((
                                            i + 1,
                                            ModuleItem::Stmt(
                                                self.create_workflow_id_assignment(&name, span),
                                            ),
                                        ));
                                        // In workflow mode, also register the workflow function
                                        if self.mode == TransformMode::Workflow {
                                            items_to_insert.push((
                                                i + 1,
                                                ModuleItem::Stmt(
                                                    self.create_workflow_registration(&name, span),
                                                ),
                                            ));
                                        }
                                    }
                            }
                        }
                    }
                }
                ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(default_decl)) => {
                    // Default exports
                    if let DefaultDecl::Fn(fn_expr) = &default_decl.decl {
                        // Check if this is a workflow function by checking for "default" key
                        if self.workflow_function_names.contains("default") {
                            // Only add workflowId for named default exports
                            // Anonymous ones are handled by default_workflow_exports
                            if let Some(ident) = &fn_expr.ident {
                                // Named default export: use the function name
                                let fn_name = ident.sym.to_string();
                                items_to_insert.push((
                                    i + 1,
                                    ModuleItem::Stmt(self.create_workflow_id_assignment(
                                        &fn_name,
                                        fn_expr.function.span,
                                    )),
                                ));
                                // In workflow mode, also register the workflow function
                                if self.mode == TransformMode::Workflow {
                                    items_to_insert.push((
                                        i + 1,
                                        ModuleItem::Stmt(self.create_workflow_registration(
                                            &fn_name,
                                            fn_expr.function.span,
                                        )),
                                    ));
                                }
                            }
                            // Anonymous default exports will have workflowId added by
                            // default_workflow_exports processing
                        }
                    }
                }
                ModuleItem::Stmt(Stmt::Decl(Decl::Fn(fn_decl))) => {
                    // Non-exported function declaration
                    let fn_name = fn_decl.ident.sym.to_string();
                    if self.workflow_function_names.contains(&fn_name) {
                        items_to_insert.push((
                            i + 1,
                            ModuleItem::Stmt(
                                self.create_workflow_id_assignment(&fn_name, fn_decl.function.span),
                            ),
                        ));
                        // In workflow mode, also register the workflow function
                        if self.mode == TransformMode::Workflow {
                            items_to_insert.push((
                                i + 1,
                                ModuleItem::Stmt(
                                    self.create_workflow_registration(
                                        &fn_name,
                                        fn_decl.function.span,
                                    ),
                                ),
                            ));
                        }
                    }
                }
                ModuleItem::Stmt(Stmt::Decl(Decl::Var(var_decl))) => {
                    // Non-exported variable declaration
                    for declarator in &var_decl.decls {
                        if let Pat::Ident(binding) = &declarator.name {
                            let name = binding.id.sym.to_string();
                            if self.workflow_function_names.contains(&name)
                                && let Some(init) = &declarator.init {
                                    let span = match &**init {
                                        Expr::Fn(fn_expr) => fn_expr.function.span,
                                        Expr::Arrow(arrow_expr) => arrow_expr.span,
                                        _ => declarator.span,
                                    };
                                    items_to_insert.push((
                                        i + 1,
                                        ModuleItem::Stmt(
                                            self.create_workflow_id_assignment(&name, span),
                                        ),
                                    ));
                                    // In workflow mode, also register the workflow function
                                    if self.mode == TransformMode::Workflow {
                                        items_to_insert.push((
                                            i + 1,
                                            ModuleItem::Stmt(
                                                self.create_workflow_registration(&name, span),
                                            ),
                                        ));
                                    }
                                }
                        }
                    }
                }
                _ => {}
            }
        }

        // Insert workflowId assignments in reverse order to maintain indices
        for (index, item) in items_to_insert.into_iter().rev() {
            items.insert(index, item);
        }

        // Clear workflow_exports_to_expand since workflowId is now added inline
        self.workflow_exports_to_expand.clear();

        // A module can only have one default export, so default workflow exports and
        // default class exports are mutually exclusive.
        debug_assert!(
            self.default_workflow_exports.is_empty() || self.default_class_exports.is_empty(),
            "both default_workflow_exports and default_class_exports are populated"
        );

        // Handle default workflow exports (all modes)
        // We need to: 1) find the export default position, 2) replace it with const declaration,
        // 3) add workflowId assignment, 4) add export default at the end
        if !self.default_workflow_exports.is_empty() {
            let default_workflows: Vec<_> = std::mem::take(&mut self.default_workflow_exports);
            let default_exports: Vec<_> = std::mem::take(&mut self.default_exports_to_replace);

            // Find and remove the original export default, note its position
            let mut export_position = None;
            for (i, item) in items.iter().enumerate() {
                match item {
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(_))
                    | ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(_)) => {
                        export_position = Some(i);
                        break;
                    }
                    _ => {}
                }
            }

            if let Some(pos) = export_position {
                // Remove the original export default
                items.remove(pos);

                // Insert in correct order: const, workflowId, export default
                for (const_name, fn_expr, span) in default_workflows {
                    // Insert const declaration at the original export position
                    items.insert(
                        pos,
                        ModuleItem::Stmt(Stmt::Decl(Decl::Var(Box::new(VarDecl {
                            span: DUMMY_SP,
                            ctxt: SyntaxContext::empty(),
                            kind: VarDeclKind::Const,
                            declare: false,
                            decls: vec![VarDeclarator {
                                span: DUMMY_SP,
                                name: Pat::Ident(BindingIdent {
                                    id: Ident::new(
                                        const_name.clone().into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    ),
                                    type_ann: None,
                                }),
                                init: Some(Box::new(fn_expr)),
                                definite: false,
                            }],
                        })))),
                    );

                    // Insert workflowId assignment after const
                    items.insert(
                        pos + 1,
                        ModuleItem::Stmt(self.create_workflow_id_assignment(&const_name, span)),
                    );

                    // In workflow mode, also insert registration after workflowId
                    let export_pos = if self.mode == TransformMode::Workflow {
                        items.insert(
                            pos + 2,
                            ModuleItem::Stmt(self.create_workflow_registration(&const_name, span)),
                        );
                        pos + 3
                    } else {
                        pos + 2
                    };

                    // Insert export default at the end (after workflowId and optional registration)
                    for (_export_name, replacement_expr) in &default_exports {
                        items.insert(
                            export_pos,
                            ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(
                                ExportDefaultExpr {
                                    span: DUMMY_SP,
                                    expr: Box::new(replacement_expr.clone()),
                                },
                            )),
                        );
                    }
                }
            }
        } else {
            // Handle cases where default exports need to be converted but no const declaration
            let default_exports: Vec<_> = std::mem::take(&mut self.default_exports_to_replace);
            for (export_name, replacement_expr) in default_exports {
                for item in items.iter_mut() {
                    match item {
                        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(export_default)) => {
                            if export_name == "default" {
                                *item = ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(
                                    ExportDefaultExpr {
                                        span: export_default.span,
                                        expr: Box::new(replacement_expr.clone()),
                                    },
                                ));
                                break;
                            }
                        }
                        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(export_default))
                            if export_name == "default" => {
                                *item = ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(
                                    ExportDefaultExpr {
                                        span: export_default.span,
                                        expr: Box::new(replacement_expr.clone()),
                                    },
                                ));
                                break;
                            }
                        _ => {}
                    }
                }
            }
        }

        // Handle default class exports that need a binding name.
        // Rewrites `export default class { ... }` to:
        //   const __DefaultClass = class __DefaultClass { ... };
        //   export default __DefaultClass;
        if !self.default_class_exports.is_empty() {
            let class_exports: Vec<_> = std::mem::take(&mut self.default_class_exports);
            // A module can only have one default export, so at most one rewrite is queued.
            debug_assert!(
                class_exports.len() <= 1,
                "expected at most one default class export rewrite, got {}",
                class_exports.len()
            );

            // Find the original export default position
            let mut export_position = None;
            for (i, item) in items.iter().enumerate() {
                match item {
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(_))
                    | ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(_)) => {
                        export_position = Some(i);
                        break;
                    }
                    _ => {}
                }
            }

            if let Some(pos) = export_position {
                // Remove the original export default
                items.remove(pos);

                for (const_name, class_expr) in class_exports {
                    // Insert: const __DefaultClass = class __DefaultClass { ... };
                    items.insert(
                        pos,
                        ModuleItem::Stmt(Stmt::Decl(Decl::Var(Box::new(VarDecl {
                            span: DUMMY_SP,
                            ctxt: SyntaxContext::empty(),
                            kind: VarDeclKind::Const,
                            declare: false,
                            decls: vec![VarDeclarator {
                                span: DUMMY_SP,
                                name: Pat::Ident(BindingIdent {
                                    id: Ident::new(
                                        const_name.clone().into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    ),
                                    type_ann: None,
                                }),
                                init: Some(Box::new(Expr::Class(class_expr))),
                                definite: false,
                            }],
                        })))),
                    );

                    // Insert: export default __DefaultClass;
                    items.insert(
                        pos + 1,
                        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(ExportDefaultExpr {
                            span: DUMMY_SP,
                            expr: Box::new(Expr::Ident(Ident::new(
                                const_name.into(),
                                DUMMY_SP,
                                SyntaxContext::empty(),
                            ))),
                        })),
                    );
                }
            }
        }

        // Clear the workflow_functions_needing_id since we've already processed them
        self.workflow_functions_needing_id.clear();

        // In step mode, add inline IIFE registrations right after
        // each step function declaration, registering in a global Map.
        if matches!(self.mode, TransformMode::Step) && !self.step_functions_needing_id.is_empty() {
            let step_functions: Vec<_> = std::mem::take(&mut self.step_functions_needing_id);
            let mut items_to_insert: Vec<(usize, ModuleItem)> = Vec::new();

            for (i, item) in items.iter().enumerate() {
                match item {
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export_decl)) => {
                        // Exported step functions
                        match &export_decl.decl {
                            Decl::Fn(fn_decl) => {
                                let fn_name = fn_decl.ident.sym.to_string();
                                if step_functions.iter().any(|(name, _)| name == &fn_name) {
                                    items_to_insert.push((
                                        i + 1,
                                        ModuleItem::Stmt(self.create_step_registration_stmt(
                                            &fn_name,
                                            fn_decl.function.span,
                                        )),
                                    ));
                                }
                            }
                            Decl::Var(var_decl) => {
                                for declarator in &var_decl.decls {
                                    if let Pat::Ident(binding) = &declarator.name {
                                        let name = binding.id.sym.to_string();
                                        if step_functions.iter().any(|(n, _)| n == &name)
                                            && let Some(init) = &declarator.init {
                                                let span = match &**init {
                                                    Expr::Fn(fn_expr) => fn_expr.function.span,
                                                    Expr::Arrow(arrow_expr) => arrow_expr.span,
                                                    _ => declarator.span,
                                                };
                                                items_to_insert.push((
                                                    i + 1,
                                                    ModuleItem::Stmt(
                                                        self.create_step_registration_stmt(
                                                            &name, span,
                                                        ),
                                                    ),
                                                ));
                                            }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(default_decl)) => {
                        // Default exported step function
                        if let DefaultDecl::Fn(fn_expr) = &default_decl.decl
                            && let Some(ident) = &fn_expr.ident {
                                let fn_name = ident.sym.to_string();
                                if step_functions.iter().any(|(name, _)| name == &fn_name) {
                                    items_to_insert.push((
                                        i + 1,
                                        ModuleItem::Stmt(self.create_step_registration_stmt(
                                            &fn_name,
                                            fn_expr.function.span,
                                        )),
                                    ));
                                }
                            }
                    }
                    ModuleItem::Stmt(Stmt::Decl(Decl::Fn(fn_decl))) => {
                        // Non-exported function declaration
                        let fn_name = fn_decl.ident.sym.to_string();
                        if step_functions.iter().any(|(name, _)| name == &fn_name) {
                            items_to_insert.push((
                                i + 1,
                                ModuleItem::Stmt(self.create_step_registration_stmt(
                                    &fn_name,
                                    fn_decl.function.span,
                                )),
                            ));
                        }
                    }
                    ModuleItem::Stmt(Stmt::Decl(Decl::Var(var_decl))) => {
                        // Non-exported variable declaration
                        for declarator in &var_decl.decls {
                            if let Pat::Ident(binding) = &declarator.name {
                                let name = binding.id.sym.to_string();
                                if step_functions.iter().any(|(n, _)| n == &name)
                                    && let Some(init) = &declarator.init {
                                        let span = match &**init {
                                            Expr::Fn(fn_expr) => fn_expr.function.span,
                                            Expr::Arrow(arrow_expr) => arrow_expr.span,
                                            _ => declarator.span,
                                        };
                                        items_to_insert.push((
                                            i + 1,
                                            ModuleItem::Stmt(
                                                self.create_step_registration_stmt(&name, span),
                                            ),
                                        ));
                                    }
                            }
                        }
                    }
                    _ => {}
                }
            }

            // Insert items in reverse order to maintain correct indices
            items_to_insert.sort_by_key(|a| std::cmp::Reverse(a.0));
            for (pos, item) in items_to_insert {
                items.insert(pos, item);
            }
        }

        // In workflow mode, convert step functions to const declarations
        // (Must be after visit_mut_children_with so step_function_names is populated)
        if self.mode == TransformMode::Workflow {
            let mut items_to_replace: Vec<(usize, ModuleItem)> = Vec::new();

            for (idx, item) in items.iter_mut().enumerate() {
                match item {
                    // Handle exported function declarations
                    ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(export_decl)) => {
                        if let Decl::Fn(fn_decl) = &export_decl.decl {
                            let fn_name = fn_decl.ident.sym.to_string();
                            if self.is_module_level_step(&fn_name) {
                                // This is a step function - convert to var declaration (for named
                                // functions)
                                let step_id =
                                    self.create_id(Some(&fn_name), fn_decl.function.span, false);
                                let initializer = self.create_step_initializer(&step_id);
                                // Preserve the original identifier's syntax context to avoid SWC
                                // renaming
                                let orig_ctxt = fn_decl.ident.ctxt;
                                export_decl.decl = Decl::Var(Box::new(VarDecl {
                                    span: fn_decl.function.span,
                                    ctxt: orig_ctxt,
                                    kind: VarDeclKind::Var,
                                    decls: vec![VarDeclarator {
                                        span: fn_decl.function.span,
                                        name: Pat::Ident(BindingIdent {
                                            id: Ident::new(
                                                fn_name.as_str().into(),
                                                fn_decl.ident.span,
                                                orig_ctxt,
                                            ),
                                            type_ann: None,
                                        }),
                                        init: Some(Box::new(initializer)),
                                        definite: false,
                                    }],
                                    declare: false,
                                }));
                            }
                        } else if let Decl::Var(var_decl) = &mut export_decl.decl {
                            // Handle exported variable declarations (arrow functions)
                            // Check if any declarators are step functions
                            let has_step_functions = var_decl.decls.iter().any(|declarator| {
                                if let Pat::Ident(binding) = &declarator.name {
                                    let name = binding.id.sym.to_string();
                                    self.is_module_level_step(&name)
                                } else {
                                    false
                                }
                            });

                            if has_step_functions {
                                let mut new_var_decl = (**var_decl).clone();
                                // Preserve the original variable kind (let/const)
                                let original_kind = var_decl.kind;
                                // Process all step functions in this VarDecl
                                for declarator in &mut new_var_decl.decls {
                                    if let Pat::Ident(binding) = &declarator.name {
                                        let name = binding.id.sym.to_string();
                                        if self.is_module_level_step(&name) {
                                            // This is an exported step function variable - convert
                                            // to assignment
                                            let step_id =
                                                self.create_id(Some(&name), declarator.span, false);
                                            let initializer =
                                                self.create_step_initializer(&step_id);
                                            // Preserve the original identifier's syntax context to
                                            // avoid SWC renaming
                                            let orig_ctxt = binding.id.ctxt;
                                            declarator.init = Some(Box::new(initializer));
                                            // Update the identifier's syntax context
                                            let new_ident = Ident::new(
                                                name.as_str().into(),
                                                binding.id.span,
                                                orig_ctxt,
                                            );
                                            if let Pat::Ident(ref mut new_binding) = declarator.name
                                            {
                                                new_binding.id = new_ident;
                                            }
                                        }
                                    }
                                }
                                new_var_decl.kind = original_kind;
                                export_decl.decl = Decl::Var(Box::new(new_var_decl));
                            }
                        }
                    }
                    // Handle non-exported function declarations
                    ModuleItem::Stmt(Stmt::Decl(Decl::Fn(fn_decl))) => {
                        let fn_name = fn_decl.ident.sym.to_string();
                        if self.is_module_level_step(&fn_name) {
                            // This is a non-exported step function - convert to var declaration
                            // (for named functions)
                            let step_id =
                                self.create_id(Some(&fn_name), fn_decl.function.span, false);
                            let initializer = self.create_step_initializer(&step_id);
                            // Preserve the original identifier's syntax context to avoid SWC
                            // renaming
                            let orig_ctxt = fn_decl.ident.ctxt;
                            let var_decl = Decl::Var(Box::new(VarDecl {
                                span: fn_decl.function.span,
                                ctxt: orig_ctxt,
                                kind: VarDeclKind::Var,
                                decls: vec![VarDeclarator {
                                    span: fn_decl.function.span,
                                    name: Pat::Ident(BindingIdent {
                                        id: Ident::new(
                                            fn_name.as_str().into(),
                                            fn_decl.ident.span,
                                            orig_ctxt,
                                        ),
                                        type_ann: None,
                                    }),
                                    init: Some(Box::new(initializer)),
                                    definite: false,
                                }],
                                declare: false,
                            }));

                            items_to_replace.push((idx, ModuleItem::Stmt(Stmt::Decl(var_decl))));
                        }
                    }
                    // Handle non-exported variable declarations (arrow functions)
                    ModuleItem::Stmt(Stmt::Decl(Decl::Var(var_decl))) => {
                        // Check if any declarators are step functions
                        let has_step_functions = var_decl.decls.iter().any(|declarator| {
                            if let Pat::Ident(binding) = &declarator.name {
                                let name = binding.id.sym.to_string();
                                self.is_module_level_step(&name)
                            } else {
                                false
                            }
                        });

                        if has_step_functions {
                            let mut new_var_decl = (**var_decl).clone();
                            // Preserve the original variable kind (let/const)
                            let original_kind = var_decl.kind;
                            // Process all step functions in this VarDecl
                            for declarator in &mut new_var_decl.decls {
                                if let Pat::Ident(binding) = &declarator.name {
                                    let name = binding.id.sym.to_string();
                                    if self.is_module_level_step(&name) {
                                        // This is a non-exported step function variable - convert
                                        // to assignment
                                        let step_id =
                                            self.create_id(Some(&name), declarator.span, false);
                                        let initializer = self.create_step_initializer(&step_id);
                                        declarator.init = Some(Box::new(initializer));
                                    }
                                }
                            }
                            new_var_decl.kind = original_kind;
                            items_to_replace.push((
                                idx,
                                ModuleItem::Stmt(Stmt::Decl(Decl::Var(Box::new(new_var_decl)))),
                            ));
                        }
                    }
                    _ => {}
                }
            }

            // Apply replacements in reverse order to maintain indices
            for (idx, new_item) in items_to_replace.iter().rev() {
                items[*idx] = new_item.clone();
            }
        }

        // Note: dead-code elimination runs once at the end of
        // `visit_mut_program` (after nested step functions have been hoisted
        // to the module top level). Running it here would prematurely strip
        // imports referenced only by hoisted step bodies.
    }

    fn visit_mut_fn_decl(&mut self, fn_decl: &mut FnDecl) {
        let fn_name = fn_decl.ident.sym.to_string();

        // Check for step directive first
        if self.has_step_directive(&fn_decl.function, false) {
            // Validate that it's async - emit error if not
            // It's valid - proceed with transformation
            self.insert_step_function_name(fn_name.clone());

            match self.mode {
                TransformMode::Step => {
                    self.remove_use_step_directive(&mut fn_decl.function.body);
                    self.create_registration_call(&fn_name, fn_decl.function.span);
                }
                TransformMode::Workflow => {
                    // For workflow mode, we need to replace the entire declaration
                    // This will be handled at a higher level
                }
                TransformMode::Detect => {}
            }
        } else if self.has_workflow_directive(&fn_decl.function, false) {
            // Validate that it's async - emit error if not
            if !fn_decl.function.is_async {
                emit_error(WorkflowErrorKind::NonAsyncFunction {
                    span: fn_decl.function.span,
                    directive: "use workflow",
                });
            } else {
                // It's valid - proceed with transformation
                self.workflow_function_names.insert(fn_name.clone());

                match self.mode {
                    TransformMode::Step => {
                        // Workflow functions are not processed in step mode
                    }
                    TransformMode::Workflow => {
                        // For workflow mode, we need to replace the entire declaration
                        // This will be handled at a higher level
                    }
                    TransformMode::Detect => {}
                }
            }
        }

        // Track parent function name for nested step hoisting
        let old_parent_name = self.current_parent_function_name.clone();
        self.current_parent_function_name = Some(fn_name.clone());

        // For non-exported workflow functions, set current_workflow_function_name
        // so that nested step IDs are namespaced under the workflow name. Exported
        // workflow functions set this in `visit_mut_export_decl`. Without this,
        // step IDs registered in step mode (via `visit_mut_object_lit`) would not
        // match the IDs looked up in workflow mode (via `WORKFLOW_USE_STEP`),
        // producing a runtime "step not found" failure.
        let old_workflow_name = self.current_workflow_function_name.clone();
        if self.workflow_function_names.contains(&fn_name) {
            self.current_workflow_function_name = Some(fn_name);
        }

        fn_decl.visit_mut_children_with(self);

        // Restore parent function name
        self.current_parent_function_name = old_parent_name;
        self.current_workflow_function_name = old_workflow_name;
    }

    fn visit_mut_stmt(&mut self, stmt: &mut Stmt) {
        self.process_stmt(stmt);
    }

    fn visit_mut_block_stmt(&mut self, block: &mut BlockStmt) {
        for stmt in block.stmts.iter_mut() {
            self.process_stmt(stmt);
        }
    }

    fn visit_mut_export_decl(&mut self, export_decl: &mut ExportDecl) {
        // Check if this is a workflow function first, to set in_workflow_function flag
        let is_workflow_function = if let Decl::Fn(fn_decl) = &export_decl.decl {
            let fn_name = fn_decl.ident.sym.to_string();
            self.workflow_function_names.contains(&fn_name)
                || self.has_workflow_directive(&fn_decl.function, true)
        } else {
            false
        };

        if let Decl::Fn(fn_decl) = &export_decl.decl {
            tracing::trace!(
                "export fn {} workflow? {} (mode={:?})",
                fn_decl.ident.sym,
                is_workflow_function,
                self.mode
            );
        }

        let old_in_workflow = self.in_workflow_function;
        let old_workflow_name = self.current_workflow_function_name.clone();
        if is_workflow_function {
            self.in_workflow_function = true;
            // Get the function name for context tracking
            if let Decl::Fn(fn_decl) = &export_decl.decl {
                self.current_workflow_function_name = Some(fn_decl.ident.sym.to_string());
            }
        }

        match &mut export_decl.decl {
            Decl::Fn(fn_decl) => {
                let fn_name = fn_decl.ident.sym.to_string();

                // Check for step directive first
                if self.has_step_directive(&fn_decl.function, true) {
                    // Validate that it's async - emit error if not
                    // It's valid - proceed with transformation
                    self.insert_step_function_name(fn_name.clone());

                    match self.mode {
                        TransformMode::Step => {
                            self.remove_use_step_directive(&mut fn_decl.function.body);
                            self.create_registration_call(&fn_name, fn_decl.function.span);
                            export_decl.visit_mut_children_with(self);
                        }
                        TransformMode::Workflow => {
                            // Collect for later conversion in visit_mut_module_items
                            self.remove_use_step_directive(&mut fn_decl.function.body);
                            let step_id =
                                self.create_id(Some(&fn_name), fn_decl.function.span, false);
                            self.step_exports_to_convert.push((
                                fn_name.clone(),
                                step_id,
                                fn_decl.function.span,
                            ));
                        }
                        TransformMode::Detect => {}
                    }
                } else if is_workflow_function {
                    // Validate that it's async - emit error if not
                    if !fn_decl.function.is_async {
                        emit_error(WorkflowErrorKind::NonAsyncFunction {
                            span: fn_decl.function.span,
                            directive: "use workflow",
                        });
                    } else {
                        // It's valid - proceed with transformation
                        self.workflow_function_names.insert(fn_name.clone());

                        match self.mode {
                            TransformMode::Step => {
                                // Workflow functions need step hoisting first, then transformation
                                // Store fn_name for later use after visiting children
                            }
                            TransformMode::Workflow => {
                                // Just remove the directive - workflowId is added inline in
                                // visit_mut_module_items
                                self.remove_use_workflow_directive(&mut fn_decl.function.body);
                            }
                            TransformMode::Detect => {}
                        }
                    }
                    export_decl.visit_mut_children_with(self);

                    // After visiting, process the function again for cleanup and Step mode
                    // transformation
                    if let Decl::Fn(fn_decl) = &mut export_decl.decl {
                        let fn_name = fn_decl.ident.sym.to_string();

                        // Remove empty statements from the function body (left by nested step
                        // hoisting) and filter out var declarations with Invalid expressions
                        if let Some(body) = &mut fn_decl.function.body {
                            // Remove empty statements
                            body.stmts.retain(|stmt| !matches!(stmt, Stmt::Empty(_)));

                            // Clean up var declarations with Invalid expressions
                            for stmt in body.stmts.iter_mut() {
                                if let Stmt::Decl(Decl::Var(var_decl)) = stmt {
                                    var_decl.decls.retain(|decl| {
                                        !matches!(decl.init.as_deref(), Some(Expr::Invalid(_)))
                                    });
                                }
                            }

                            // Remove empty var declarations
                            body.stmts.retain(|stmt| {
                                !matches!(stmt, Stmt::Decl(Decl::Var(var_decl)) if var_decl.decls.is_empty())
                            });
                        }

                        // In Step mode, transform workflow function AFTER step hoisting
                        if matches!(self.mode, TransformMode::Step) {
                            self.remove_use_workflow_directive(&mut fn_decl.function.body);
                            if let Some(body) = &mut fn_decl.function.body {
                                let error_msg = format!(
                                    "You attempted to execute workflow {} function directly. To \
                                     start a workflow, use start({}) from workflow/api",
                                    fn_name, fn_name
                                );
                                let error_expr = Expr::New(NewExpr {
                                    span: DUMMY_SP,
                                    ctxt: SyntaxContext::empty(),
                                    callee: Box::new(Expr::Ident(Ident::new(
                                        "Error".into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    ))),
                                    args: Some(vec![ExprOrSpread {
                                        spread: None,
                                        expr: Box::new(Expr::Lit(Lit::Str(Str {
                                            span: DUMMY_SP,
                                            value: error_msg.into(),
                                            raw: None,
                                        }))),
                                    }]),
                                    type_args: None,
                                });
                                body.stmts = vec![Stmt::Throw(ThrowStmt {
                                    span: DUMMY_SP,
                                    arg: Box::new(error_expr),
                                })];
                            }
                            self.workflow_functions_needing_id
                                .push((fn_name.clone(), fn_decl.function.span));
                        }
                    }
                } else {
                    export_decl.visit_mut_children_with(self);
                }
            }
            Decl::Var(var_decl) => {
                // Handle exported variable declarations with function expressions/arrow functions
                for decl in var_decl.decls.iter_mut() {
                    if let Some(init) = &mut decl.init
                        && let Pat::Ident(binding) = &decl.name {
                            let name = binding.id.sym.to_string();

                            match &mut **init {
                                Expr::Fn(fn_expr) => {
                                    if self.should_transform_function(&fn_expr.function, true) {
                                        match self.mode {
                                            TransformMode::Step => {
                                                self.remove_use_step_directive(
                                                    &mut fn_expr.function.body,
                                                );
                                                self.create_registration_call(
                                                    &name,
                                                    fn_expr.function.span,
                                                );
                                            }
                                            TransformMode::Workflow => {
                                                // Replace the function expression with an
                                                // initializer call
                                                self.remove_use_step_directive(
                                                    &mut fn_expr.function.body,
                                                );
                                                let step_id = self.create_id(
                                                    Some(&name),
                                                    fn_expr.function.span,
                                                    false,
                                                );
                                                // Replace the entire function expression with the
                                                // initializer
                                                **init = self.create_step_initializer(&step_id);
                                            }
                                            TransformMode::Detect => {}
                                        }
                                    } else if self
                                        .should_transform_workflow_function(&fn_expr.function, true)
                                    {
                                        match self.mode {
                                            TransformMode::Step => {
                                                // In step mode, transform workflow function
                                                // expression with throw error
                                                self.remove_use_workflow_directive(
                                                    &mut fn_expr.function.body,
                                                );

                                                if let Some(body) = &mut fn_expr.function.body {
                                                    let error_msg = format!(
                                                        "You attempted to execute workflow {} \
                                                         function directly. To start a workflow, \
                                                         use start({}) from workflow/api",
                                                        name, name
                                                    );
                                                    let error_expr = Expr::New(NewExpr {
                                                        span: DUMMY_SP,
                                                        ctxt: SyntaxContext::empty(),
                                                        callee: Box::new(Expr::Ident(Ident::new(
                                                            "Error".into(),
                                                            DUMMY_SP,
                                                            SyntaxContext::empty(),
                                                        ))),
                                                        args: Some(vec![ExprOrSpread {
                                                            spread: None,
                                                            expr: Box::new(Expr::Lit(Lit::Str(
                                                                Str {
                                                                    span: DUMMY_SP,
                                                                    value: error_msg.into(),
                                                                    raw: None,
                                                                },
                                                            ))),
                                                        }]),
                                                        type_args: None,
                                                    });
                                                    body.stmts = vec![Stmt::Throw(ThrowStmt {
                                                        span: DUMMY_SP,
                                                        arg: Box::new(error_expr),
                                                    })];
                                                }

                                                self.workflow_functions_needing_id
                                                    .push((name.clone(), fn_expr.function.span));
                                            }
                                            TransformMode::Workflow => {
                                                // Just remove the directive - workflowId is added
                                                // inline in visit_mut_module_items
                                                self.remove_use_workflow_directive(
                                                    &mut fn_expr.function.body,
                                                );
                                            }
                                            TransformMode::Detect => {}
                                        }
                                    }
                                }
                                Expr::Arrow(arrow_expr) => {
                                    // Check for step directive first
                                    if self.has_step_directive_arrow(arrow_expr, true) {
                                        // Validate that it's async - emit error if not
                                        // It's valid - proceed with transformation
                                        self.insert_step_function_name(name.clone());

                                        match self.mode {
                                            TransformMode::Step => {
                                                self.remove_use_step_directive_arrow(
                                                    &mut arrow_expr.body,
                                                );
                                                self.create_registration_call(
                                                    &name,
                                                    arrow_expr.span,
                                                );
                                            }
                                            TransformMode::Workflow => {
                                                // Replace the arrow function with an initializer
                                                // call
                                                self.remove_use_step_directive_arrow(
                                                    &mut arrow_expr.body,
                                                );
                                                let step_id = self.create_id(
                                                    Some(&name),
                                                    arrow_expr.span,
                                                    false,
                                                );
                                                // Replace the entire arrow function with the
                                                // initializer
                                                **init = self.create_step_initializer(&step_id);
                                            }
                                            TransformMode::Detect => {}
                                        }
                                    } else if self.has_workflow_directive_arrow(arrow_expr, true) {
                                        // Validate that it's async - emit error if not
                                        if !arrow_expr.is_async {
                                            emit_error(WorkflowErrorKind::NonAsyncFunction {
                                                span: arrow_expr.span,
                                                directive: "use workflow",
                                            });
                                        } else {
                                            // It's valid - proceed with transformation
                                            self.workflow_function_names.insert(name.clone());

                                            match self.mode {
                                                TransformMode::Step => {
                                                    // In step mode, transform workflow arrow
                                                    // function with throw error
                                                    self.remove_use_workflow_directive_arrow(
                                                        &mut arrow_expr.body,
                                                    );

                                                    let error_msg = format!(
                                                        "You attempted to execute workflow {} \
                                                         function directly. To start a workflow, \
                                                         use start({}) from workflow/api",
                                                        name, name
                                                    );
                                                    let error_expr = Expr::New(NewExpr {
                                                        span: DUMMY_SP,
                                                        ctxt: SyntaxContext::empty(),
                                                        callee: Box::new(Expr::Ident(Ident::new(
                                                            "Error".into(),
                                                            DUMMY_SP,
                                                            SyntaxContext::empty(),
                                                        ))),
                                                        args: Some(vec![ExprOrSpread {
                                                            spread: None,
                                                            expr: Box::new(Expr::Lit(Lit::Str(
                                                                Str {
                                                                    span: DUMMY_SP,
                                                                    value: error_msg.into(),
                                                                    raw: None,
                                                                },
                                                            ))),
                                                        }]),
                                                        type_args: None,
                                                    });
                                                    *arrow_expr.body = arrow_block!(fn_body(
                                                            DUMMY_SP,
                                                            SyntaxContext::empty(),
                                                            vec![Stmt::Throw(ThrowStmt {
                                                                span: DUMMY_SP,
                                                                arg: Box::new(error_expr),
                                                            })]
                                                        ));

                                                    self.workflow_functions_needing_id
                                                        .push((name.clone(), arrow_expr.span));
                                                }
                                                TransformMode::Workflow => {
                                                    // Just remove the directive - workflowId is
                                                    // added inline in visit_mut_module_items
                                                    self.remove_use_workflow_directive_arrow(
                                                        &mut arrow_expr.body,
                                                    );
                                                }
                                                TransformMode::Detect => {}
                                            }
                                        }
                                    }
                                }
                                Expr::Object(obj_lit) => {
                                    // Check for arrow functions in object properties with step
                                    // directives
                                    self.process_object_properties_for_step_functions(
                                        obj_lit, &name,
                                    );
                                }
                                Expr::Call(call_expr) => {
                                    // Check arguments for object literals containing step functions
                                    for arg in &mut call_expr.args {
                                        if let Expr::Object(obj_lit) = &mut *arg.expr {
                                            self.process_object_properties_for_step_functions(
                                                obj_lit, &name,
                                            );
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                }
                export_decl.visit_mut_children_with(self);
            }
            _ => {
                export_decl.visit_mut_children_with(self);
            }
        }

        // Remove workflow directive after processing children (for Decl::Var cases)
        // Decl::Fn is handled case-by-case above based on mode and nested steps
        if is_workflow_function
            && let Decl::Var(var_decl) = &mut export_decl.decl {
                // Handle arrow functions and function expressions in var declarations
                for declarator in var_decl.decls.iter_mut() {
                    if let Some(init) = &mut declarator.init {
                        match &mut **init {
                            Expr::Arrow(arrow_expr) => {
                                // For arrow functions, always remove directive (they can't have
                                // nested steps in the same way)
                                self.remove_use_workflow_directive_arrow(&mut arrow_expr.body);
                            }
                            Expr::Fn(fn_expr) => {
                                // For function expressions, always remove directive
                                self.remove_use_workflow_directive(&mut fn_expr.function.body);
                            }
                            _ => {}
                        }
                    }
                }
            }

        // Restore in_workflow_function flag
        self.in_workflow_function = old_in_workflow;
        self.current_workflow_function_name = old_workflow_name;
    }

    fn visit_mut_var_decl(&mut self, var_decl: &mut VarDecl) {
        // Handle variable declarations with function expressions
        for decl in var_decl.decls.iter_mut() {
            if let Some(init) = &mut decl.init
                && let Pat::Ident(binding) = &decl.name {
                    let name = binding.id.sym.to_string();

                    match &mut **init {
                        Expr::Fn(fn_expr) => {
                            let has_step = self.has_step_directive(&fn_expr.function, false);
                            let has_workflow =
                                self.has_workflow_directive(&fn_expr.function, false);

                            // Check for step directive first
                            if has_step {
                                // Validate that it's async - emit error if not
                                // It's valid - proceed with transformation
                                self.insert_step_function_name(name.clone());

                                // Inside a function (for example a workflow body), a
                                // `const name = async function () { "use step" }` is a
                                // nested step, exactly like the arrow form below: it is
                                // hoisted, namespaced by the enclosing function and
                                // handed the closure variables it captures. Treating it
                                // as a module-level step registered nothing in step mode
                                // and called an unregistered, un-namespaced step ID
                                // without its closure variables in workflow mode.
                                if !self.in_module_level {
                                    let parent_name = self
                                        .current_parent_function_name
                                        .clone()
                                        .unwrap_or_default();
                                    match self.mode {
                                        TransformMode::Step => {
                                            let mut cloned_function = fn_expr.function.clone();
                                            self.remove_use_step_directive(
                                                &mut cloned_function.body,
                                            );
                                            let closure_vars =
                                                ClosureVariableCollector::collect_from_function(
                                                    &cloned_function,
                                                    &self.module_imports,
                                                    &self.declared_identifiers,
                                                );
                                            let hoisted_fn_expr = FnExpr {
                                                ident: Some(Ident::new(
                                                    name.clone().into(),
                                                    DUMMY_SP,
                                                    SyntaxContext::empty(),
                                                )),
                                                function: cloned_function,
                                            };
                                            self.push_nested_step_function((
                                                name.clone(),
                                                hoisted_fn_expr,
                                                fn_expr.function.span,
                                                closure_vars,
                                                false, // Not an arrow function
                                                parent_name,
                                                false, // Regular functions have their own `this`
                                            ));
                                            // Keep the original with the directive stripped, so
                                            // direct (non-workflow) calls keep normal closure
                                            // semantics; the hoisted copy is registered separately.
                                            self.remove_use_step_directive(
                                                &mut fn_expr.function.body,
                                            );
                                        }
                                        TransformMode::Workflow => {
                                            let step_fn_name = self.record_nested_step_name(
                                                &name,
                                                &parent_name,
                                                fn_expr.function.span,
                                            );
                                            let step_id = self.create_id(
                                                Some(&step_fn_name),
                                                fn_expr.function.span,
                                                false,
                                            );
                                            let closure_vars =
                                                ClosureVariableCollector::collect_from_function(
                                                    &fn_expr.function,
                                                    &self.module_imports,
                                                    &self.declared_identifiers,
                                                );
                                            **init = self.create_step_proxy_reference(
                                                &step_id,
                                                &closure_vars,
                                            );
                                        }
                                        TransformMode::Detect => {}
                                    }
                                    continue;
                                }

                                match self.mode {
                                    TransformMode::Step => {
                                        self.remove_use_step_directive(&mut fn_expr.function.body);
                                        self.create_registration_call(&name, fn_expr.function.span);
                                    }
                                    TransformMode::Workflow => {
                                        // Keep the function expression but replace its body with a
                                        // proxy call
                                        self.remove_use_step_directive(&mut fn_expr.function.body);
                                        if let Some(body) = &mut fn_expr.function.body {
                                            let step_id = self.create_id(
                                                Some(&name),
                                                fn_expr.function.span,
                                                false,
                                            );
                                            let mut proxy_call = self.create_step_proxy(&step_id);
                                            // Add function arguments to the proxy call
                                            if let Expr::Call(call) = &mut proxy_call {
                                                call.args = fn_expr
                                                    .function
                                                    .params
                                                    .iter()
                                                    .map(|param| {
                                                        // Check if this is a rest parameter
                                                        let is_rest =
                                                            matches!(param.pat, Pat::Rest(_));
                                                        ExprOrSpread {
                                                            spread: if is_rest {
                                                                Some(DUMMY_SP)
                                                            } else {
                                                                None
                                                            },
                                                            expr: Box::new(
                                                                self.pat_to_expr(&param.pat),
                                                            ),
                                                        }
                                                    })
                                                    .collect();
                                            }
                                            body.stmts = vec![Stmt::Return(ReturnStmt {
                                                span: DUMMY_SP,
                                                arg: Some(Box::new(proxy_call)),
                                            })];
                                        }
                                    }
                                    TransformMode::Detect => {}
                                }
                            } else if has_workflow {
                                // Validate that it's async - emit error if not
                                if !fn_expr.function.is_async {
                                    emit_error(WorkflowErrorKind::NonAsyncFunction {
                                        span: fn_expr.function.span,
                                        directive: "use workflow",
                                    });
                                } else {
                                    // It's valid - proceed with transformation
                                    self.workflow_function_names.insert(name.clone());

                                    // Visit the function body with workflow context so that
                                    // any nested steps (including those inside callback
                                    // object literals) are extracted and namespaced under
                                    // this workflow's name. This must happen before the
                                    // body is replaced (in step mode) or the directive is
                                    // removed (in workflow mode).
                                    let old_in_workflow = self.in_workflow_function;
                                    let old_workflow_name =
                                        self.current_workflow_function_name.clone();
                                    let old_parent_name = self.current_parent_function_name.clone();
                                    let old_in_module = self.in_module_level;
                                    self.in_workflow_function = true;
                                    self.current_workflow_function_name = Some(name.clone());
                                    self.current_parent_function_name = Some(name.clone());
                                    self.in_module_level = false;
                                    if let Some(body) = &mut fn_expr.function.body {
                                        body.visit_mut_with(self);
                                    }
                                    self.in_workflow_function = old_in_workflow;
                                    self.current_workflow_function_name = old_workflow_name;
                                    self.current_parent_function_name = old_parent_name;
                                    self.in_module_level = old_in_module;

                                    match self.mode {
                                        TransformMode::Step => {
                                            // In step mode, transform workflow function with throw
                                            // error
                                            self.remove_use_workflow_directive(
                                                &mut fn_expr.function.body,
                                            );
                                            if let Some(body) = &mut fn_expr.function.body {
                                                let error_msg = format!(
                                                    "You attempted to execute workflow {} \
                                                     function directly. To start a workflow, use \
                                                     start({}) from workflow/api",
                                                    name, name
                                                );
                                                let error_expr = Expr::New(NewExpr {
                                                    span: DUMMY_SP,
                                                    ctxt: SyntaxContext::empty(),
                                                    callee: Box::new(Expr::Ident(Ident::new(
                                                        "Error".into(),
                                                        DUMMY_SP,
                                                        SyntaxContext::empty(),
                                                    ))),
                                                    args: Some(vec![ExprOrSpread {
                                                        spread: None,
                                                        expr: Box::new(Expr::Lit(Lit::Str(Str {
                                                            span: DUMMY_SP,
                                                            value: error_msg.into(),
                                                            raw: None,
                                                        }))),
                                                    }]),
                                                    type_args: None,
                                                });
                                                body.stmts = vec![Stmt::Throw(ThrowStmt {
                                                    span: DUMMY_SP,
                                                    arg: Box::new(error_expr),
                                                })];
                                            }
                                            self.workflow_functions_needing_id
                                                .push((name.clone(), fn_expr.function.span));
                                        }
                                        TransformMode::Workflow => {
                                            // In workflow mode, just remove the directive
                                            // Non-export workflow functions don't get transformed
                                            self.remove_use_workflow_directive(
                                                &mut fn_expr.function.body,
                                            );
                                        }
                                        TransformMode::Detect => {}
                                    }
                                }
                            } else {
                                // Regular function expression (not step/workflow) - track parent
                                // context for nested steps
                                let old_parent = self.current_parent_function_name.clone();
                                let old_in_module = self.in_module_level;
                                self.current_parent_function_name = Some(name.clone());
                                self.in_module_level = false;
                                fn_expr.visit_mut_children_with(self);
                                self.current_parent_function_name = old_parent;
                                self.in_module_level = old_in_module;
                                // Continue to next declarator (don't return early)
                            }
                        }
                        Expr::Arrow(arrow_expr) => {
                            let has_step = self.has_step_directive_arrow(arrow_expr, false);
                            let has_workflow = self.has_workflow_directive_arrow(arrow_expr, false);

                            // Check for step directive first
                            if has_step {
                                // Validate that it's async - emit error if not
                                // It's valid - proceed with transformation
                                self.insert_step_function_name(name.clone());

                                // Check if we're inside any function (nested), not just workflow
                                // functions
                                if !self.in_module_level {
                                    // Detect whether the arrow body references the
                                    // enclosing function's `this`. If so, we need to
                                    // hoist as a regular function (so `apply(thisVal,
                                    // args)` rebinds) and `.bind(this)` the workflow-
                                    // mode proxy reference.
                                    let references_lexical_this =
                                        LexicalThisDetector::detect_in_arrow(arrow_expr);
                                    match self.mode {
                                        TransformMode::Step => {
                                            // Hoist arrow function to module scope
                                            let mut cloned_arrow = arrow_expr.clone();
                                            self.remove_use_step_directive_arrow(
                                                &mut cloned_arrow.body,
                                            );

                                            // Collect closure variables before conversion
                                            let closure_vars =
                                                ClosureVariableCollector::collect_from_arrow_expr(
                                                    &cloned_arrow,
                                                    &self.module_imports,
                                                    &self.declared_identifiers,
                                                );

                                            // Create a function expression from the arrow function
                                            // (We need to convert it to a regular function for
                                            // hoisting)
                                            let fn_expr = FnExpr {
                                                ident: Some(Ident::new(
                                                    name.clone().into(),
                                                    DUMMY_SP,
                                                    SyntaxContext::empty(),
                                                )),
                                                function: Box::new(Function {
                                                    this_param: None,
                                                    params: cloned_arrow
                                                        .params
                                                        .iter()
                                                        .map(|pat| Param {
                                                            span: DUMMY_SP,
                                                            decorators: vec![],
                                                            pat: pat.clone(),
                                                        })
                                                        .collect(),
                                                    decorators: vec![],
                                                    span: cloned_arrow.span,
                                                    ctxt: SyntaxContext::empty(),
                                                    body: match *cloned_arrow.body {
                                                        arrow_block!(block) => Some(block),
                                                        ArrowBody::Expr(expr) => Some(fn_body(
                                                            DUMMY_SP,
                                                            SyntaxContext::empty(),
                                                            vec![Stmt::Return(ReturnStmt {
                                                                span: DUMMY_SP,
                                                                arg: Some(expr),
                                                            })],
                                                        )),
                                                    },
                                                    is_generator: false,
                                                    is_async: cloned_arrow.is_async,
                                                    type_params: cloned_arrow.type_params.clone(),
                                                    return_type: cloned_arrow.return_type.clone(),
                                                }),
                                            };

                                            self.push_nested_step_function((
                                                name.clone(),
                                                fn_expr,
                                                arrow_expr.span,
                                                closure_vars,
                                                true, // Was an arrow function
                                                self.current_parent_function_name
                                                    .clone()
                                                    .unwrap_or_default(),
                                                references_lexical_this,
                                            ));

                                            // Keep the original arrow with the directive stripped,
                                            // so that direct (non-workflow) calls work with normal
                                            // closure semantics. The hoisted copy (with
                                            // __private_getClosureVars) is registered separately.
                                            self.remove_use_step_directive_arrow(
                                                &mut arrow_expr.body,
                                            );
                                        }
                                        TransformMode::Workflow => {
                                            // Replace with proxy reference (not a function call)
                                            // Use current_parent_function_name to match step mode's
                                            // ID generation
                                            let parent_workflow = self
                                                .current_parent_function_name
                                                .clone()
                                                .unwrap_or_default();
                                            let step_fn_name = self.record_nested_step_name(
                                                &name,
                                                &parent_workflow,
                                                arrow_expr.span,
                                            );
                                            let step_id = self.create_id(
                                                Some(&step_fn_name),
                                                arrow_expr.span,
                                                false,
                                            );

                                            // Collect closure variables
                                            let closure_vars =
                                                ClosureVariableCollector::collect_from_arrow_expr(
                                                    arrow_expr,
                                                    &self.module_imports,
                                                    &self.declared_identifiers,
                                                );
                                            **init = self.create_step_proxy_reference_maybe_bound(
                                                    &step_id,
                                                    &closure_vars,
                                                    references_lexical_this,
                                                );
                                        }
                                        TransformMode::Detect => {}
                                    }
                                } else {
                                    // At module level - handle normally
                                    match self.mode {
                                        TransformMode::Step => {
                                            self.remove_use_step_directive_arrow(
                                                &mut arrow_expr.body,
                                            );
                                            self.create_registration_call(&name, arrow_expr.span);
                                        }
                                        TransformMode::Workflow => {
                                            // Keep the arrow function but replace its body with a
                                            // proxy call
                                            self.remove_use_step_directive_arrow(
                                                &mut arrow_expr.body,
                                            );
                                            let step_id =
                                                self.create_id(Some(&name), arrow_expr.span, false);
                                            let mut proxy_call = self.create_step_proxy(&step_id);
                                            // Add function arguments to the proxy call
                                            if let Expr::Call(call) = &mut proxy_call {
                                                call.args = arrow_expr
                                                    .params
                                                    .iter()
                                                    .map(|param| {
                                                        // Check if this is a rest parameter
                                                        let is_rest = matches!(param, Pat::Rest(_));
                                                        ExprOrSpread {
                                                            spread: if is_rest {
                                                                Some(DUMMY_SP)
                                                            } else {
                                                                None
                                                            },
                                                            expr: Box::new(self.pat_to_expr(param)),
                                                        }
                                                    })
                                                    .collect();
                                            }
                                            *arrow_expr.body = ArrowBody::Expr(Box::new(proxy_call));
                                        }
                                        TransformMode::Detect => {}
                                    }
                                }
                            } else if has_workflow {
                                // Validate that it's async - emit error if not
                                if !arrow_expr.is_async {
                                    emit_error(WorkflowErrorKind::NonAsyncFunction {
                                        span: arrow_expr.span,
                                        directive: "use workflow",
                                    });
                                } else {
                                    // It's valid - proceed with transformation
                                    self.workflow_function_names.insert(name.clone());

                                    // Visit the arrow body with workflow context so that any
                                    // nested steps (including those inside callback object
                                    // literals like `tools: () => ({ exec: async () => {
                                    // 'use step'; ... } })`) are extracted and namespaced
                                    // under this workflow's name. This must happen before
                                    // the body is replaced (in step mode) or the directive
                                    // is removed (in workflow mode).
                                    let old_in_workflow = self.in_workflow_function;
                                    let old_workflow_name =
                                        self.current_workflow_function_name.clone();
                                    let old_parent_name = self.current_parent_function_name.clone();
                                    let old_in_module = self.in_module_level;
                                    self.in_workflow_function = true;
                                    self.current_workflow_function_name = Some(name.clone());
                                    self.current_parent_function_name = Some(name.clone());
                                    self.in_module_level = false;
                                    arrow_expr.body.visit_mut_with(self);
                                    self.in_workflow_function = old_in_workflow;
                                    self.current_workflow_function_name = old_workflow_name;
                                    self.current_parent_function_name = old_parent_name;
                                    self.in_module_level = old_in_module;

                                    match self.mode {
                                        TransformMode::Step => {
                                            // In step mode, transform workflow arrow function with
                                            // throw error
                                            self.remove_use_workflow_directive_arrow(
                                                &mut arrow_expr.body,
                                            );
                                            let error_msg = format!(
                                                "You attempted to execute workflow {} function \
                                                 directly. To start a workflow, use start({}) \
                                                 from workflow/api",
                                                name, name
                                            );
                                            let error_expr = Expr::New(NewExpr {
                                                span: DUMMY_SP,
                                                ctxt: SyntaxContext::empty(),
                                                callee: Box::new(Expr::Ident(Ident::new(
                                                    "Error".into(),
                                                    DUMMY_SP,
                                                    SyntaxContext::empty(),
                                                ))),
                                                args: Some(vec![ExprOrSpread {
                                                    spread: None,
                                                    expr: Box::new(Expr::Lit(Lit::Str(Str {
                                                        span: DUMMY_SP,
                                                        value: error_msg.into(),
                                                        raw: None,
                                                    }))),
                                                }]),
                                                type_args: None,
                                            });
                                            *arrow_expr.body = arrow_block!(fn_body(
                                                DUMMY_SP,
                                                SyntaxContext::empty(),
                                                vec![Stmt::Throw(ThrowStmt {
                                                    span: DUMMY_SP,
                                                    arg: Box::new(error_expr),
                                                })]
                                            ));
                                            self.workflow_functions_needing_id
                                                .push((name.clone(), arrow_expr.span));
                                        }
                                        TransformMode::Workflow => {
                                            // In workflow mode, just remove the directive
                                            // Non-export workflow functions don't get transformed
                                            self.remove_use_workflow_directive_arrow(
                                                &mut arrow_expr.body,
                                            );
                                        }
                                        TransformMode::Detect => {}
                                    }
                                }
                            } else {
                                // Regular arrow function (not step/workflow) - track parent context
                                // for nested steps
                                let old_parent = self.current_parent_function_name.clone();
                                let old_in_module = self.in_module_level;
                                self.current_parent_function_name = Some(name.clone());
                                self.in_module_level = false;
                                arrow_expr.visit_mut_children_with(self);
                                self.current_parent_function_name = old_parent;
                                self.in_module_level = old_in_module;
                                // Continue to next declarator (don't return early)
                            }
                        }
                        Expr::Object(obj_lit) => {
                            // Check for arrow functions in object properties with step directives
                            self.process_object_properties_for_step_functions(obj_lit, &name);
                        }
                        Expr::Call(call_expr) => {
                            // Check arguments for object literals containing step functions
                            for arg in &mut call_expr.args {
                                if let Expr::Object(obj_lit) = &mut *arg.expr {
                                    self.process_object_properties_for_step_functions(
                                        obj_lit, &name,
                                    );
                                }
                            }
                        }
                        _ => {}
                    }
                }
        }

        // Visit each declarator individually so that class expressions pick up
        // the binding they are assigned to, e.g. `Bash` in
        // `var Bash = class _Bash {}`. The binding name is what is accessible
        // at module scope (the internal `_Bash` is only in scope inside the
        // class body), so it is what generated registration code must use.
        // The name is set per declarator: with `var A = class {}, B = class {}`
        // each class must resolve to its own binding.
        for decl in var_decl.decls.iter_mut() {
            let class_binding = match (&decl.name, decl.init.as_deref()) {
                (Pat::Ident(binding), Some(init))
                    if Self::class_expr_of_initializer(init).is_some() =>
                {
                    Some(binding.id.sym.to_string())
                }
                _ => None,
            };
            self.current_class_binding_name = class_binding;
            decl.visit_mut_with(self);
            self.current_class_binding_name = None;
        }
    }

    // Handle JSX attributes with function values
    fn visit_mut_jsx_attr(&mut self, attr: &mut JSXAttr) {
        // Track function names from JSX attributes
        if let (Some(JSXAttrValue::JSXExprContainer(_container)), JSXAttrName::Ident(_ident_name)) =
            (&attr.value, &attr.name)
        {
            // Store the attribute name for function naming
            // This would need to be added to the struct as a field
        }

        attr.visit_mut_children_with(self);
    }

    // Handle object properties with function values
    fn visit_mut_prop_or_spread(&mut self, prop: &mut PropOrSpread) {
        if let PropOrSpread::Prop(boxed_prop) = prop {
            match &mut **boxed_prop {
                Prop::Method(method_prop) => {
                    // Handle object methods
                    let has_workflow =
                        self.has_use_workflow_directive(&method_prop.function.body);

                    if has_workflow && !method_prop.function.is_async {
                        emit_error(WorkflowErrorKind::NonAsyncFunction {
                            span: method_prop.function.span,
                            directive: "use workflow",
                        });
                    }
                }
                // A class expression as a property value (`{ Job: class {} }`)
                // takes the property key as its name. The name is only used
                // for IDs; see `current_class_binding_from_key`.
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
                // Note: Prop::Getter validation is handled in
                // process_object_properties_for_step_functions to avoid emitting duplicate
                // errors when the visitor recurses into the same node.
                _ => {}
            }
        }

        prop.visit_mut_children_with(self);
    }

    // Handle class declarations to track class name for static methods
    fn visit_mut_class_decl(&mut self, class_decl: &mut ClassDecl) {
        let class_name = class_decl.ident.sym.to_string();
        let old_class_name = self.current_class_name.take();
        let old_is_nested = std::mem::replace(&mut self.current_class_is_nested, false);

        if self.in_module_level {
            self.current_class_name = Some(class_name.clone());

            // Check if class has custom serialization methods
            // (WORKFLOW_SERIALIZE/WORKFLOW_DESERIALIZE)
            if self.has_custom_serialization_methods(&class_decl.class) {
                self.classes_needing_serialization
                    .insert(class_name.clone());
            }
        } else {
            // A class declared inside a function would only be registered when
            // that function runs, not at module load. Leave `current_class_name`
            // unset so step methods / serialization inside it are reported
            // instead of generating a registration that cannot be resolved.
            self.current_class_is_nested = true;
            if self.has_custom_serialization_methods(&class_decl.class) {
                self.report_nested_class(
                    class_decl.class.span,
                    "custom serialization (WORKFLOW_SERIALIZE/WORKFLOW_DESERIALIZE)",
                );
            }
        }

        // Visit the class body (this populates static_step_methods_to_strip)
        class_decl.class.visit_mut_with(self);

        // In workflow mode, remove static and instance step methods from the class body
        if matches!(self.mode, TransformMode::Workflow) {
            let static_methods_to_strip: Vec<_> = self
                .static_step_methods_to_strip
                .iter()
                .filter(|(cn, _, _)| cn == &class_name)
                .map(|(_, mn, _)| mn.clone())
                .collect();

            let instance_methods_to_strip: Vec<_> = self
                .instance_step_methods_to_strip
                .iter()
                .filter(|(cn, _, _)| cn == &class_name)
                .map(|(_, mn, _)| mn.clone())
                .collect();

            let instance_getters_to_strip: Vec<_> = self
                .instance_getter_steps_to_strip
                .iter()
                .filter(|(cn, _, _)| cn == &class_name)
                .map(|(_, gn, _)| gn.clone())
                .collect();

            let static_getters_to_strip: Vec<_> = self
                .static_getter_steps_to_strip
                .iter()
                .filter(|(cn, _, _)| cn == &class_name)
                .map(|(_, gn, _)| gn.clone())
                .collect();

            if !static_methods_to_strip.is_empty()
                || !instance_methods_to_strip.is_empty()
                || !instance_getters_to_strip.is_empty()
                || !static_getters_to_strip.is_empty()
            {
                class_decl.class.body.retain(|member| {
                    if let ClassMember::Method(method) = member {
                        // Handle both identifier and string keys for method names
                        let method_name = match &method.key {
                            PropName::Ident(ident) => Some(ident.sym.to_string()),
                            PropName::Str(s) => Some(s.value.to_string_lossy().to_string()),
                            _ => None,
                        };

                        if let Some(method_name) = method_name {
                            // Check getters separately (they have MethodKind::Getter)
                            if matches!(method.kind, MethodKind::Getter) {
                                if method.is_static {
                                    return !static_getters_to_strip.contains(&method_name);
                                } else {
                                    return !instance_getters_to_strip.contains(&method_name);
                                }
                            }
                            if method.is_static {
                                return !static_methods_to_strip.contains(&method_name);
                            } else {
                                return !instance_methods_to_strip.contains(&method_name);
                            }
                        }
                    }
                    true
                });

                // After stripping "use step" methods, eliminate private class
                // members (both JS native `#field`/`#method()` and TypeScript
                // `private field`/`private method()`) that are no longer
                // referenced by any remaining member.
                ClassMemberRefCollector::retain_referenced_private_members(
                    &mut class_decl.class.body,
                );
            }
        }

        // Restore previous class name
        self.current_class_name = old_class_name;
        self.current_class_is_nested = old_is_nested;
    }

    // Handle class expressions to track class name for static methods
    fn visit_mut_class_expr(&mut self, class_expr: &mut ClassExpr) {
        // Get the binding name set by visit_mut_var_decl / visit_mut_assign_expr /
        // visit_mut_prop_or_spread (e.g., "Foo" from `var Foo = class { ... }`)
        let binding_name = self.current_class_binding_name.take();
        let binding_from_key = std::mem::replace(&mut self.current_class_binding_from_key, false);

        // Compute the tracked class name: prefer the binding name (e.g. `Foo`
        // from `var Foo = class _Foo {}`) over the internal class expression
        // name (`_Foo`), falling back to a generated `AnonymousClass<N>`. The
        // name is used to derive step and class IDs, and to match the
        // registrations recorded while visiting the body.
        //
        // Generated registration code never references a class expression by
        // name: `visit_mut_expr` wraps the expression in an IIFE that receives
        // the class as an argument (see `wrap_class_expr_with_registrations`),
        // so the class does not need a module-scope binding at all, only a
        // name for its IDs. A class nested inside a function is the exception:
        // its registration would only run when that function runs, not at
        // module load, so any step method or custom serialization found in
        // its body is reported as a compile error instead.
        let old_class_name = self.current_class_name.take();
        let old_is_nested = std::mem::replace(&mut self.current_class_is_nested, false);

        let tracked_class_name = if self.in_module_level {
            let name = self.resolve_class_expr_name(class_expr, binding_name.clone());
            self.current_class_name = name.clone();
            name
        } else {
            self.current_class_is_nested = true;
            None
        };

        // Check if class has custom serialization methods (WORKFLOW_SERIALIZE/WORKFLOW_DESERIALIZE)
        let has_serde = self.has_custom_serialization_methods(&class_expr.class);
        if has_serde {
            match &tracked_class_name {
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

        // When the class expression is anonymous and its name comes from the
        // variable it is assigned to, the name is inserted as the class's own
        // identifier if the expression ends up wrapped in a registration IIFE
        // (`var Foo = class {}` -> `var Foo = (...)(class Foo {})`), so that
        // `.name` survives the wrapping. Names derived from property keys are
        // not inserted: `exports.Foo = class { m() { Foo } }` may refer to an
        // unrelated outer `Foo`, which a class-scoped `Foo` would shadow.
        // Generated names leave `.name` untouched: the original position
        // inferred no name either.
        let (ident_to_insert, name_to_define) =
            match (&binding_name, class_expr.ident.is_none(), binding_from_key) {
                (Some(name), true, false) => (Some(name.clone()), None),
                (Some(name), true, true) => (None, Some(name.clone())),
                _ => (None, None),
            };

        // Visit the class body (this populates static_step_methods_to_strip)
        class_expr.class.visit_mut_with(self);

        // In workflow mode, remove static and instance step methods from the class body
        if let (TransformMode::Workflow, Some(tracked_class_name)) =
            (&self.mode, &tracked_class_name)
        {
            let static_methods_to_strip: Vec<_> = self
                .static_step_methods_to_strip
                .iter()
                .filter(|(cn, _, _)| cn == tracked_class_name)
                .map(|(_, mn, _)| mn.clone())
                .collect();

            let instance_methods_to_strip: Vec<_> = self
                .instance_step_methods_to_strip
                .iter()
                .filter(|(cn, _, _)| cn == tracked_class_name)
                .map(|(_, mn, _)| mn.clone())
                .collect();

            let instance_getters_to_strip: Vec<_> = self
                .instance_getter_steps_to_strip
                .iter()
                .filter(|(cn, _, _)| cn == tracked_class_name)
                .map(|(_, gn, _)| gn.clone())
                .collect();

            let static_getters_to_strip: Vec<_> = self
                .static_getter_steps_to_strip
                .iter()
                .filter(|(cn, _, _)| cn == tracked_class_name)
                .map(|(_, gn, _)| gn.clone())
                .collect();

            if !static_methods_to_strip.is_empty()
                || !instance_methods_to_strip.is_empty()
                || !instance_getters_to_strip.is_empty()
                || !static_getters_to_strip.is_empty()
            {
                class_expr.class.body.retain(|member| {
                    if let ClassMember::Method(method) = member
                        && let PropName::Ident(ident) = &method.key {
                            let method_name = ident.sym.to_string();
                            if matches!(method.kind, MethodKind::Getter) {
                                if method.is_static {
                                    return !static_getters_to_strip.contains(&method_name);
                                } else {
                                    return !instance_getters_to_strip.contains(&method_name);
                                }
                            }
                            if method.is_static {
                                return !static_methods_to_strip.contains(&method_name);
                            } else {
                                return !instance_methods_to_strip.contains(&method_name);
                            }
                        }
                    true
                });

                // Dead-code-eliminate unreferenced private members
                ClassMemberRefCollector::retain_referenced_private_members(
                    &mut class_expr.class.body,
                );
            }
        }

        // Hand off to `visit_mut_expr`, which owns the enclosing `Expr` and can
        // replace it with the registration IIFE.
        self.pending_class_expr_registration = tracked_class_name.map(|name| PendingClassExpr {
            name,
            ident_to_insert,
            name_to_define,
            has_custom_serialization: has_serde,
        });

        // Restore previous class name
        self.current_class_name = old_class_name;
        self.current_class_is_nested = old_is_nested;
    }

    // Handle class methods
    fn visit_mut_class_method(&mut self, method: &mut ClassMethod) {
        // Handle getter methods (separate from regular methods since getters can't be async)
        if matches!(method.kind, MethodKind::Getter) {
            let has_step = self.has_use_step_directive(&method.function.body);
            let has_workflow = self.has_use_workflow_directive(&method.function.body);

            if has_workflow {
                HANDLER.with(|handler| {
                    handler
                        .struct_span_err(
                            method.span,
                            "Getters cannot be marked with \"use workflow\". Only static methods, \
                             functions, and object methods are supported.",
                        )
                        .emit()
                });
            } else if has_step {
                // Getters don't need async validation (they can't be async syntactically,
                // but the step runtime handles them as async)

                // Get getter name
                let getter_name = match &method.key {
                    PropName::Ident(ident) => ident.sym.to_string(),
                    PropName::Str(s) => s.value.to_string_lossy().to_string(),
                    _ => {
                        // Complex key - skip
                        method.visit_mut_children_with(self);
                        return;
                    }
                };

                // Get class name
                let class_name = match &self.current_class_name {
                    Some(name) => name.clone(),
                    None => {
                        // The enclosing class is declared inside a function (or
                        // has nothing to register), so the getter cannot be
                        // registered. Report it and leave the getter untouched.
                        self.report_nested_class(method.span, "\"use step\" getters");
                        method.visit_mut_children_with(self);
                        return;
                    }
                };

                // Use . separator for static, # for instance (same as regular methods)
                let separator = if method.is_static { "." } else { "#" };
                let full_name = format!("{}{}{}", class_name, separator, getter_name);
                let hoisted_parent_name = format!("{}${}", class_name, getter_name);

                self.insert_step_function_name(full_name.clone());
                if !method.is_static {
                    self.classes_needing_serialization
                        .insert(class_name.clone());
                }

                let step_id = self.create_id(Some(&full_name), method.function.span, false);

                match self.mode {
                    TransformMode::Step => {
                        self.remove_use_step_directive(&mut method.function.body);

                        // Track for registration after class
                        // (will use Object.getOwnPropertyDescriptor on prototype or class)
                        if method.is_static {
                            self.static_getter_step_registrations.push((
                                class_name.clone(),
                                getter_name.clone(),
                                step_id,
                                method.function.span,
                            ));
                        } else {
                            self.instance_getter_step_registrations.push((
                                class_name.clone(),
                                getter_name.clone(),
                                step_id,
                                method.function.span,
                            ));
                        }

                        let old_parent = self.current_parent_function_name.clone();
                        self.current_parent_function_name = Some(hoisted_parent_name);
                        method.visit_mut_children_with(self);
                        self.current_parent_function_name = old_parent;
                    }
                    TransformMode::Workflow => {
                        self.remove_use_step_directive(&mut method.function.body);

                        // Track to be stripped and replaced with Object.defineProperty
                        if method.is_static {
                            self.static_getter_steps_to_strip.push((
                                class_name.clone(),
                                getter_name.clone(),
                                step_id,
                            ));
                        } else {
                            self.instance_getter_steps_to_strip.push((
                                class_name.clone(),
                                getter_name.clone(),
                                step_id,
                            ));
                        }
                    }
                    TransformMode::Detect => {}
                }
            } else {
                method.visit_mut_children_with(self);
            }
            return;
        }

        if !method.is_static {
            // Instance methods can have "use step" (but not "use workflow")
            let has_step = self.has_use_step_directive(&method.function.body);
            let has_workflow = self.has_use_workflow_directive(&method.function.body);

            if has_workflow {
                // Workflows on instance methods don't make sense (workflows are entry points)
                HANDLER.with(|handler| {
                    handler
                        .struct_span_err(
                            method.span,
                            "Instance methods cannot be marked with \"use workflow\". Only static \
                             methods, functions, and object methods are supported.",
                        )
                        .emit()
                });
            } else if has_step {
                // Instance methods with "use step" are supported

                // Get method name
                let method_name = match &method.key {
                    PropName::Ident(ident) => ident.sym.to_string(),
                    PropName::Str(s) => s.value.to_string_lossy().to_string(),
                    _ => {
                        // Complex key - skip
                        method.visit_mut_children_with(self);
                        return;
                    }
                };

                // Get class name (must be set by visit_mut_class)
                let class_name = match &self.current_class_name {
                    Some(name) => name.clone(),
                    None => {
                        // The enclosing class is declared inside a function, so
                        // the method cannot be registered at module load.
                        // Report it and leave the method untouched.
                        self.report_nested_class(method.span, "\"use step\" methods");
                        method.visit_mut_children_with(self);
                        return;
                    }
                };

                // Generate full qualified name using # for instance methods: ClassName#methodName
                let full_name = format!("{}#{}", class_name, method_name);

                // For nested step hoisting, use $ instead of # to produce valid JS identifiers
                let hoisted_parent_name = format!("{}${}", class_name, method_name);

                self.insert_step_function_name(full_name.clone());

                // Track class for serialization (needed for `this` serialization)
                self.classes_needing_serialization
                    .insert(class_name.clone());

                // Generate step ID
                let step_id = self.create_id(Some(&full_name), method.function.span, false);

                match self.mode {
                    TransformMode::Step => {
                        // Remove directive
                        self.remove_use_step_directive(&mut method.function.body);

                        // Track for registration after class (will use prototype)
                        self.instance_method_step_registrations.push((
                            class_name.clone(),
                            method_name.clone(),
                            step_id,
                            method.function.span,
                        ));

                        // Set current_parent_function_name for nested step hoisting
                        // This prevents self-referential aliases like `const helper = helper;`
                        // Use $ instead of # to produce valid JS identifiers
                        let old_parent = self.current_parent_function_name.clone();
                        self.current_parent_function_name = Some(hoisted_parent_name.clone());

                        // Visit children to process nested step functions
                        method.visit_mut_children_with(self);

                        // Restore parent function name
                        self.current_parent_function_name = old_parent;
                    }
                    TransformMode::Workflow => {
                        // Remove directive for consistency with other modes
                        self.remove_use_step_directive(&mut method.function.body);

                        // Track this method to be stripped from the class and assigned as a
                        // property
                        self.instance_step_methods_to_strip.push((
                            class_name.clone(),
                            method_name.clone(),
                            step_id,
                        ));
                        // Note: No need to visit children in Workflow mode since the method body
                        // will be stripped and replaced with a proxy call
                    }
                    TransformMode::Detect => {}
                }
            } else {
                method.visit_mut_children_with(self);
            }
        } else {
            // Static methods can be step/workflow functions
            let has_step = self.has_use_step_directive(&method.function.body);
            let has_workflow = self.has_use_workflow_directive(&method.function.body);

            if has_step || has_workflow {
                // Validate async only for workflow functions (step functions may be sync)
                if has_workflow && !method.function.is_async {
                    emit_error(WorkflowErrorKind::NonAsyncFunction {
                        span: method.function.span,
                        directive: "use workflow",
                    });
                    return;
                }

                // Get method name
                let method_name = match &method.key {
                    PropName::Ident(ident) => ident.sym.to_string(),
                    PropName::Str(s) => s.value.to_string_lossy().to_string(),
                    _ => {
                        // Complex key - skip
                        method.visit_mut_children_with(self);
                        return;
                    }
                };

                // Get class name (must be set by visit_mut_class)
                let class_name = match &self.current_class_name {
                    Some(name) => name.clone(),
                    None => {
                        // The enclosing class is declared inside a function, so
                        // the method cannot be registered at module load.
                        // Report it and leave the method untouched.
                        self.report_nested_class(
                            method.span,
                            if has_workflow {
                                "\"use workflow\" methods"
                            } else {
                                "\"use step\" methods"
                            },
                        );
                        method.visit_mut_children_with(self);
                        return;
                    }
                };

                // Generate full qualified name: ClassName.methodName
                let full_name = format!("{}.{}", class_name, method_name);

                if has_step {
                    self.insert_step_function_name(full_name.clone());

                    // Track class for serialization (needed for `this` serialization in static
                    // method calls)
                    self.classes_needing_serialization
                        .insert(class_name.clone());

                    match self.mode {
                        TransformMode::Step => {
                            // Remove directive
                            self.remove_use_step_directive(&mut method.function.body);

                            // Generate step ID
                            let step_id =
                                self.create_id(Some(&full_name), method.function.span, false);

                            // Track for registration after class
                            self.static_method_step_registrations.push((
                                class_name.clone(),
                                method_name.clone(),
                                step_id,
                                method.function.span,
                            ));

                            // Visit children to process nested step functions
                            method.visit_mut_children_with(self);
                        }
                        TransformMode::Workflow => {
                            // Remove directive for consistency with other modes
                            self.remove_use_step_directive(&mut method.function.body);

                            // Generate step ID
                            let step_id =
                                self.create_id(Some(&full_name), method.function.span, false);

                            // Track this method to be stripped from the class and assigned as a
                            // property
                            self.static_step_methods_to_strip.push((
                                class_name.clone(),
                                method_name.clone(),
                                step_id,
                            ));
                            // Note: No need to visit children in Workflow mode since the method
                            // body will be stripped and replaced with a proxy call
                        }
                        TransformMode::Detect => {}
                    }
                } else if has_workflow {
                    self.workflow_function_names.insert(full_name.clone());

                    match self.mode {
                        TransformMode::Workflow => {
                            // Remove directive
                            self.remove_use_workflow_directive(&mut method.function.body);

                            // Generate workflow ID
                            let workflow_id =
                                self.create_id(Some(&full_name), method.function.span, true);

                            // Track for registration after class
                            self.static_method_workflow_registrations.push((
                                class_name.clone(),
                                method_name.clone(),
                                workflow_id,
                                method.function.span,
                            ));

                            // Visit children to process nested step functions
                            method.visit_mut_children_with(self);
                        }
                        TransformMode::Step => {
                            // Remove directive and replace body with error
                            // No need to visit children since the body is replaced
                            self.remove_use_workflow_directive(&mut method.function.body);

                            // Generate workflow ID
                            let workflow_id =
                                self.create_id(Some(&full_name), method.function.span, true);

                            // Replace body with error throw
                            method.function.body = Some(fn_body(
                                DUMMY_SP,
                                SyntaxContext::empty(),
                                vec![Stmt::Throw(ThrowStmt {
                                    span: DUMMY_SP,
                                    arg: Box::new(Expr::New(NewExpr {
                                        span: DUMMY_SP,
                                        ctxt: SyntaxContext::empty(),
                                        callee: Box::new(Expr::Ident(Ident::new(
                                            "Error".into(),
                                            DUMMY_SP,
                                            SyntaxContext::empty(),
                                        ))),
                                        args: Some(vec![ExprOrSpread {
                                            spread: None,
                                            expr: Box::new(Expr::Lit(Lit::Str(Str {
                                                span: DUMMY_SP,
                                                value: format!(
                                                    "You attempted to execute workflow {} \
                                                     function directly. To start a workflow, use \
                                                     start(workflow) from workflow/api",
                                                    full_name
                                                )
                                                .into(),
                                                raw: None,
                                            }))),
                                        }]),
                                        type_args: None,
                                    })),
                                })],
                            ));

                            // Track for workflowId assignment
                            self.static_method_workflow_registrations.push((
                                class_name.clone(),
                                method_name.clone(),
                                workflow_id,
                                method.function.span,
                            ));
                        }
                        TransformMode::Detect => {}
                    }
                }
            } else {
                method.visit_mut_children_with(self);
            }
        }
    }

    // Handle assignment expressions
    fn visit_mut_assign_expr(&mut self, assign: &mut AssignExpr) {
        // A class expression assigned to a plain identifier
        // (`Foo = class { ... }`) is referenceable through that identifier, so
        // use it as the class name unless an enclosing variable declarator
        // already provided one (`var Foo = Bar = class {}` keeps `Foo`).
        //
        // A class assigned to a property (`exports.Foo = class {}`,
        // `module.exports.Foo = class {}`) takes the property name. That name
        // is only used for IDs; see `current_class_binding_from_key`.
        let had_pending_binding = self.current_class_binding_name.is_some();
        if !had_pending_binding
            && assign.op == AssignOp::Assign
            && Self::class_expr_of_initializer(&assign.right).is_some()
        {
            match &assign.left {
                AssignTarget::Simple(SimpleAssignTarget::Ident(binding)) => {
                    self.current_class_binding_name = Some(binding.id.sym.to_string());
                }
                AssignTarget::Simple(SimpleAssignTarget::Member(member)) => {
                    if let Some(name) = Self::member_prop_name(&member.prop) {
                        self.current_class_binding_name = Some(name);
                        self.current_class_binding_from_key = true;
                    }
                }
                _ => {}
            }
        }
        assign.visit_mut_children_with(self);
        if !had_pending_binding {
            self.current_class_binding_name = None;
            self.current_class_binding_from_key = false;
        }
    }

    // Override visit_mut_expr to track closure variables and handle step functions
    fn visit_mut_expr(&mut self, expr: &mut Expr) {
        // Track closure variables first
        if !self.in_module_level && self.should_track_names
            && let Ok(name) = Name::try_from(&*expr) {
                if self.in_callee {
                    // This is a callee, we need to track the actual value
                    // For now, just track the name
                }
                self.names.push(name);
            }

        // Handle step functions that appear in expressions (e.g., return statements)
        // but are not in var declarators (those are handled in visit_mut_var_decl)
        match expr {
            Expr::Class(_) => {
                // Visit the class (runs `visit_mut_class_expr`, which records
                // the class's registrations and hands back its resolved name),
                // then wrap the expression in the registration IIFE. Clearing
                // first guards against a stale hand-off from a class that was
                // visited through a path that does not go through here.
                self.pending_class_expr_registration = None;
                expr.visit_mut_children_with(self);
                if let Some(pending) = self.pending_class_expr_registration.take() {
                    self.wrap_class_expr_with_registrations(expr, pending);
                }
                return;
            }
            Expr::Fn(fn_expr) => {
                if self.has_step_directive(&fn_expr.function, false)
                    && !self.in_module_level {
                        // Nested step function in an expression (e.g., return statement)
                        let name = fn_expr
                            .ident
                            .as_ref()
                            .map(|i| i.sym.to_string())
                            .unwrap_or_else(|| {
                                // Generate a name for anonymous functions
                                let name = format!("_anonymousStep{}", self.anonymous_fn_counter);
                                self.anonymous_fn_counter += 1;
                                name
                            });

                        if fn_expr.ident.is_some() {
                            // Only increment if we didn't use it above
                            // (the closure above already incremented)
                        }

                        self.insert_step_function_name(name.clone());

                        match self.mode {
                            TransformMode::Step => {
                                // Hoist to module scope
                                let mut cloned_function = fn_expr.function.clone();
                                self.remove_use_step_directive(&mut cloned_function.body);

                                let closure_vars = ClosureVariableCollector::collect_from_function(
                                    &cloned_function,
                                    &self.module_imports,
                                    &self.declared_identifiers,
                                );

                                let hoisted_fn_expr = FnExpr {
                                    ident: Some(Ident::new(
                                        name.clone().into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    )),
                                    function: cloned_function,
                                };

                                self.push_nested_step_function((
                                    name.clone(),
                                    hoisted_fn_expr,
                                    fn_expr.function.span,
                                    closure_vars,
                                    false, // Not an arrow function
                                    self.current_parent_function_name
                                        .clone()
                                        .unwrap_or_default(),
                                    false, // Regular functions have their own `this`
                                ));

                                // Keep the original function with the directive stripped,
                                // so that direct (non-workflow) calls work with normal closure
                                // semantics. The hoisted copy (with __private_getClosureVars) is
                                // registered separately.
                                self.remove_use_step_directive(&mut fn_expr.function.body);
                                return; // Don't visit children since we already processed
                            }
                            TransformMode::Workflow => {
                                // Replace with proxy reference
                                // Use current_parent_function_name to match step mode's ID
                                // generation
                                let parent_workflow = self
                                    .current_parent_function_name
                                    .clone()
                                    .unwrap_or_default();
                                let step_fn_name = self.record_nested_step_name(
                                    &name,
                                    &parent_workflow,
                                    fn_expr.function.span,
                                );
                                let step_id = self.create_id(
                                    Some(&step_fn_name),
                                    fn_expr.function.span,
                                    false,
                                );

                                let closure_vars = ClosureVariableCollector::collect_from_function(
                                    &fn_expr.function,
                                    &self.module_imports,
                                    &self.declared_identifiers,
                                );
                                *expr = self.create_step_proxy_reference(&step_id, &closure_vars);
                                return; // Don't visit children since we replaced the expr
                            }
                            TransformMode::Detect => {}
                        }
                    }
            }
            Expr::Arrow(arrow_expr)
                if self.has_step_directive_arrow(arrow_expr, false)
                    && !self.in_module_level => {
                        // Nested step arrow function in an expression (e.g., return statement)
                        let name = format!("_anonymousStep{}", self.anonymous_fn_counter);
                        self.anonymous_fn_counter += 1;
                        self.insert_step_function_name(name.clone());

                        // Detect whether the arrow body references the
                        // enclosing function's `this` (lexical capture).
                        let references_lexical_this =
                            LexicalThisDetector::detect_in_arrow(arrow_expr);

                        match self.mode {
                            TransformMode::Step => {
                                // Hoist to module scope
                                let mut cloned_arrow = arrow_expr.clone();
                                self.remove_use_step_directive_arrow(&mut cloned_arrow.body);

                                let closure_vars =
                                    ClosureVariableCollector::collect_from_arrow_expr(
                                        &cloned_arrow,
                                        &self.module_imports,
                                        &self.declared_identifiers,
                                    );

                                // Convert to function expression for hoisting
                                let fn_expr = FnExpr {
                                    ident: Some(Ident::new(
                                        name.clone().into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    )),
                                    function: Box::new(Function {
                                        this_param: None,
                                        params: cloned_arrow
                                            .params
                                            .iter()
                                            .map(|pat| Param {
                                                span: DUMMY_SP,
                                                decorators: vec![],
                                                pat: pat.clone(),
                                            })
                                            .collect(),
                                        decorators: vec![],
                                        span: cloned_arrow.span,
                                        ctxt: SyntaxContext::empty(),
                                        body: match *cloned_arrow.body {
                                            arrow_block!(block) => Some(block),
                                            ArrowBody::Expr(expr) => Some(fn_body(
                                                DUMMY_SP,
                                                SyntaxContext::empty(),
                                                vec![Stmt::Return(ReturnStmt {
                                                    span: DUMMY_SP,
                                                    arg: Some(expr),
                                                })],
                                            )),
                                        },
                                        is_generator: false,
                                        is_async: cloned_arrow.is_async,
                                        type_params: cloned_arrow.type_params.clone(),
                                        return_type: cloned_arrow.return_type.clone(),
                                    }),
                                };

                                self.push_nested_step_function((
                                    name.clone(),
                                    fn_expr,
                                    arrow_expr.span,
                                    closure_vars,
                                    true, // Was an arrow function
                                    self.current_parent_function_name
                                        .clone()
                                        .unwrap_or_default(),
                                    references_lexical_this,
                                ));

                                // Keep the original arrow with the directive stripped,
                                // so that direct (non-workflow) calls work with normal closure
                                // semantics. The hoisted copy (with __private_getClosureVars) is
                                // registered separately.
                                self.remove_use_step_directive_arrow(&mut arrow_expr.body);
                                return; // Don't visit children since we already processed
                            }
                            TransformMode::Workflow => {
                                // Replace with proxy reference
                                // Use current_parent_function_name to match step mode's ID
                                // generation
                                let parent_workflow = self
                                    .current_parent_function_name
                                    .clone()
                                    .unwrap_or_default();
                                let step_fn_name = self.record_nested_step_name(
                                    &name,
                                    &parent_workflow,
                                    arrow_expr.span,
                                );
                                let step_id =
                                    self.create_id(Some(&step_fn_name), arrow_expr.span, false);

                                let closure_vars =
                                    ClosureVariableCollector::collect_from_arrow_expr(
                                        arrow_expr,
                                        &self.module_imports,
                                        &self.declared_identifiers,
                                    );
                                *expr = self.create_step_proxy_reference_maybe_bound(
                                    &step_id,
                                    &closure_vars,
                                    references_lexical_this,
                                );
                                return; // Don't visit children since we replaced the expr
                            }
                            TransformMode::Detect => {}
                        }
                    }
            _ => {}
        }

        expr.visit_mut_children_with(self);
    }

    // Handle export default declarations
    fn visit_mut_export_default_decl(&mut self, decl: &mut ExportDefaultDecl) {
        match &mut decl.decl {
            DefaultDecl::Fn(fn_expr) => {
                let fn_name = fn_expr
                    .ident
                    .as_ref()
                    .map(|i| i.sym.to_string())
                    .unwrap_or_else(|| "default".to_string());

                if self.should_transform_workflow_function(&fn_expr.function, true) {
                    // For ALL default exports, track mapping from "default" to actual const name
                    let const_name = if fn_name == "default" {
                        // Anonymous: generate unique name
                        let unique_name = self.generate_unique_name("__default");
                        self.workflow_export_to_const_name
                            .insert("default".to_string(), unique_name.clone());
                        unique_name
                    } else {
                        // Named: use the function name
                        self.workflow_export_to_const_name
                            .insert("default".to_string(), fn_name.clone());
                        fn_name.clone()
                    };

                    // Always use "default" as the metadata key for default exports
                    self.workflow_function_names.insert("default".to_string());

                    match self.mode {
                        TransformMode::Step => {
                            // In step mode, replace workflow function body with error throw
                            self.remove_use_workflow_directive(&mut fn_expr.function.body);

                            let error_msg = format!(
                                "You attempted to execute workflow {} function directly. To start \
                                 a workflow, use start({}) from workflow/api",
                                const_name, const_name
                            );
                            if let Some(body) = &mut fn_expr.function.body {
                                let error_expr = Expr::New(NewExpr {
                                    span: DUMMY_SP,
                                    ctxt: SyntaxContext::empty(),
                                    callee: Box::new(Expr::Ident(Ident::new(
                                        "Error".into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    ))),
                                    args: Some(vec![ExprOrSpread {
                                        spread: None,
                                        expr: Box::new(Expr::Lit(Lit::Str(Str {
                                            span: DUMMY_SP,
                                            value: error_msg.into(),
                                            raw: None,
                                        }))),
                                    }]),
                                    type_args: None,
                                });
                                body.stmts = vec![Stmt::Throw(ThrowStmt {
                                    span: DUMMY_SP,
                                    arg: Box::new(error_expr),
                                })];
                            }

                            // For anonymous functions, convert to const declaration so we can
                            // assign workflowId
                            if fn_name == "default" {
                                // Track for const declaration and workflowId assignment
                                self.default_workflow_exports.push((
                                    const_name.clone(),
                                    Expr::Fn(fn_expr.clone()),
                                    fn_expr.function.span,
                                ));

                                // Track for replacement with identifier
                                self.default_exports_to_replace.push((
                                    fn_name.clone(),
                                    Expr::Ident(Ident::new(
                                        const_name.clone().into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    )),
                                ));
                                // workflowId assignment is handled by default_workflow_exports
                                // processing
                            } else {
                                // Named function can be referenced directly, just add workflowId
                                self.workflow_functions_needing_id
                                    .push((const_name.clone(), fn_expr.function.span));
                            }
                        }
                        TransformMode::Workflow => {
                            // Remove the directive - workflowId for named default exports is
                            // handled inline
                            self.remove_use_workflow_directive(&mut fn_expr.function.body);

                            if fn_name == "default" {
                                // Anonymous default export: convert to const declaration
                                // Track for const declaration and workflowId assignment
                                self.default_workflow_exports.push((
                                    const_name.clone(),
                                    Expr::Fn(fn_expr.clone()),
                                    fn_expr.function.span,
                                ));

                                // Track for replacement with identifier
                                self.default_exports_to_replace.push((
                                    fn_name.clone(),
                                    Expr::Ident(Ident::new(
                                        const_name.into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    )),
                                ));
                            }
                            // Named default exports: workflowId is added inline in
                            // visit_mut_module_items
                        }
                        TransformMode::Detect => {}
                    }
                } else if self.should_transform_function(&fn_expr.function, true) {
                    self.insert_step_function_name(fn_name.clone());

                    match self.mode {
                        TransformMode::Step => {
                            self.remove_use_step_directive(&mut fn_expr.function.body);
                            self.create_registration_call(&fn_name, fn_expr.function.span);
                        }
                        TransformMode::Workflow => {
                            // Replace function body with step proxy
                            self.remove_use_step_directive(&mut fn_expr.function.body);
                            if let Some(body) = &mut fn_expr.function.body {
                                let step_id =
                                    self.create_id(Some(&fn_name), fn_expr.function.span, false);
                                let mut proxy_call = self.create_step_proxy(&step_id);
                                // Add function arguments to the proxy call
                                if let Expr::Call(call) = &mut proxy_call {
                                    call.args = fn_expr
                                        .function
                                        .params
                                        .iter()
                                        .map(|param| {
                                            let is_rest = matches!(param.pat, Pat::Rest(_));
                                            ExprOrSpread {
                                                spread: if is_rest { Some(DUMMY_SP) } else { None },
                                                expr: Box::new(self.pat_to_expr(&param.pat)),
                                            }
                                        })
                                        .collect();
                                }
                                body.stmts = vec![Stmt::Return(ReturnStmt {
                                    span: DUMMY_SP,
                                    arg: Some(Box::new(proxy_call)),
                                })];
                            }
                        }
                        TransformMode::Detect => {}
                    }
                }

                decl.visit_mut_children_with(self);
            }
            DefaultDecl::Class(class_expr) => {
                // Handle `export default class { ... }` and `export default class Foo { ... }`
                // When the class has serde methods or step methods, we need a binding name
                // accessible at module scope for registration code. Named class exports
                // already have their ident in scope; for anonymous class exports, generate
                // a unique name and defer rewriting to visit_mut_module_items.
                let needs_rewrite = class_expr.ident.is_none()
                    && self.class_needs_binding_rewrite(&class_expr.class);

                // Set the binding name before visiting children.
                // Save const_name for use after visiting (current_class_binding_name
                // will be consumed by visit_mut_class_expr).
                let saved_const_name = if needs_rewrite {
                    let const_name = self.generate_unique_name("__DefaultClass");
                    self.current_class_binding_name = Some(const_name.clone());
                    Some(const_name)
                } else {
                    if let Some(ident) = &class_expr.ident {
                        self.current_class_binding_name = Some(ident.sym.to_string());
                    }
                    None
                };

                // Visit the class body so serde/step transforms run
                decl.visit_mut_children_with(self);

                // `DefaultDecl::Class` holds a `ClassExpr` directly rather than
                // an `Expr`, so the registration IIFE wrapping done by
                // `visit_mut_expr` does not apply here. The class is instead
                // rewritten to a `const` (below) and registered at module
                // level by name, so consume the hand-off. Only the identifier
                // insertion carries over, and only for classes with custom
                // serialization: downstream bundlers (e.g. Nitro's Rollup) rely
                // on the class expression name for serialization lookups.
                if let Some(pending) = self.pending_class_expr_registration.take()
                    && let (DefaultDecl::Class(class_expr), Some(name)) =
                        (&mut decl.decl, pending.ident_to_insert)
                        && class_expr.ident.is_none() && pending.has_custom_serialization {
                            class_expr.ident = Some(Self::ident(&name));
                        }

                // After visiting, defer the rewrite for anonymous classes
                if let Some(const_name) = saved_const_name
                    && let DefaultDecl::Class(class_expr) = &decl.decl {
                        self.default_class_exports
                            .push((const_name, class_expr.clone()));
                    }
            }
            _ => {
                decl.visit_mut_children_with(self);
            }
        }
    }

    // Handle export default expressions (anonymous functions and arrow functions)
    fn visit_mut_export_default_expr(&mut self, expr: &mut ExportDefaultExpr) {
        match &mut *expr.expr {
            Expr::Fn(fn_expr) => {
                // Anonymous function: export default async function() { ... }
                if self.should_transform_workflow_function(&fn_expr.function, true) {
                    // Generate unique name first so we can use it in workflow_function_names
                    let unique_name = self.generate_unique_name("__default");
                    // For function expression default exports, track mapping from "default" to
                    // actual const name
                    self.workflow_export_to_const_name
                        .insert("default".to_string(), unique_name.clone());

                    // Always use "default" as the metadata key for default exports
                    self.workflow_function_names.insert("default".to_string());

                    match self.mode {
                        TransformMode::Step => {
                            // In step mode, replace workflow function body with error throw
                            self.remove_use_workflow_directive(&mut fn_expr.function.body);
                            let error_msg = format!(
                                "You attempted to execute workflow {} function directly. To start \
                                 a workflow, use start({}) from workflow/api",
                                unique_name, unique_name
                            );
                            if let Some(body) = &mut fn_expr.function.body {
                                let error_expr = Expr::New(NewExpr {
                                    span: DUMMY_SP,
                                    ctxt: SyntaxContext::empty(),
                                    callee: Box::new(Expr::Ident(Ident::new(
                                        "Error".into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    ))),
                                    args: Some(vec![ExprOrSpread {
                                        spread: None,
                                        expr: Box::new(Expr::Lit(Lit::Str(Str {
                                            span: DUMMY_SP,
                                            value: error_msg.into(),
                                            raw: None,
                                        }))),
                                    }]),
                                    type_args: None,
                                });
                                body.stmts = vec![Stmt::Throw(ThrowStmt {
                                    span: DUMMY_SP,
                                    arg: Box::new(error_expr),
                                })];
                            }

                            // Track for const declaration and workflowId assignment
                            self.default_workflow_exports.push((
                                unique_name.clone(),
                                Expr::Fn(fn_expr.clone()),
                                fn_expr.function.span,
                            ));

                            // Track for replacement with identifier
                            self.default_exports_to_replace.push((
                                "default".to_string(),
                                Expr::Ident(Ident::new(
                                    unique_name.into(),
                                    DUMMY_SP,
                                    SyntaxContext::empty(),
                                )),
                            ));
                        }
                        TransformMode::Workflow => {
                            // In workflow mode, convert to const declaration
                            self.remove_use_workflow_directive(&mut fn_expr.function.body);

                            // Track for const declaration and workflowId assignment
                            self.default_workflow_exports.push((
                                unique_name.clone(),
                                Expr::Fn(fn_expr.clone()),
                                fn_expr.function.span,
                            ));

                            // Track for replacement with identifier
                            self.default_exports_to_replace.push((
                                "default".to_string(),
                                Expr::Ident(Ident::new(
                                    unique_name.into(),
                                    DUMMY_SP,
                                    SyntaxContext::empty(),
                                )),
                            ));
                        }
                        TransformMode::Detect => {}
                    }
                } else if self.should_transform_function(&fn_expr.function, true) {
                    // Handle step functions
                    self.insert_step_function_name("default".to_string());
                    // Similar logic for steps...
                }
            }
            Expr::Arrow(arrow_expr) => {
                // Arrow function: export default async () => { ... }
                if self.has_workflow_directive_arrow(arrow_expr, true) {
                    if !arrow_expr.is_async {
                        emit_error(WorkflowErrorKind::NonAsyncFunction {
                            span: arrow_expr.span,
                            directive: "use workflow",
                        });
                    } else {
                        // For arrow function default exports, generate unique name and track
                        // mapping
                        let unique_name = self.generate_unique_name("__default");
                        self.workflow_export_to_const_name
                            .insert("default".to_string(), unique_name.clone());

                        // Always use "default" as the metadata key for default exports
                        self.workflow_function_names.insert("default".to_string());

                        match self.mode {
                            TransformMode::Step => {
                                // In step mode, replace arrow body with throw error
                                self.remove_use_workflow_directive_arrow(&mut arrow_expr.body);
                                let error_msg = format!(
                                    "You attempted to execute workflow {} function directly. To \
                                     start a workflow, use start({}) from workflow/api",
                                    unique_name, unique_name
                                );
                                let error_expr = Expr::New(NewExpr {
                                    span: DUMMY_SP,
                                    ctxt: SyntaxContext::empty(),
                                    callee: Box::new(Expr::Ident(Ident::new(
                                        "Error".into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    ))),
                                    args: Some(vec![ExprOrSpread {
                                        spread: None,
                                        expr: Box::new(Expr::Lit(Lit::Str(Str {
                                            span: DUMMY_SP,
                                            value: error_msg.into(),
                                            raw: None,
                                        }))),
                                    }]),
                                    type_args: None,
                                });
                                // Replace arrow body with block containing throw statement
                                *arrow_expr.body = arrow_block!(fn_body(
                                    DUMMY_SP,
                                    SyntaxContext::empty(),
                                    vec![Stmt::Throw(ThrowStmt {
                                        span: DUMMY_SP,
                                        arg: Box::new(error_expr),
                                    })]
                                ));

                                // Track for const declaration and workflowId assignment
                                self.default_workflow_exports.push((
                                    unique_name.clone(),
                                    Expr::Arrow(arrow_expr.clone()),
                                    arrow_expr.span,
                                ));

                                // Track for replacement with identifier
                                self.default_exports_to_replace.push((
                                    "default".to_string(),
                                    Expr::Ident(Ident::new(
                                        unique_name.into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    )),
                                ));
                            }
                            TransformMode::Workflow => {
                                // In workflow mode, convert to const declaration
                                self.remove_use_workflow_directive_arrow(&mut arrow_expr.body);

                                // Track for const declaration and workflowId assignment
                                self.default_workflow_exports.push((
                                    unique_name.clone(),
                                    Expr::Arrow(arrow_expr.clone()),
                                    arrow_expr.span,
                                ));

                                // Track for replacement with identifier
                                self.default_exports_to_replace.push((
                                    "default".to_string(),
                                    Expr::Ident(Ident::new(
                                        unique_name.into(),
                                        DUMMY_SP,
                                        SyntaxContext::empty(),
                                    )),
                                ));
                            }
                            TransformMode::Detect => {}
                        }
                    }
                } else if self.has_step_directive_arrow(arrow_expr, true) {
                    // Handle step arrow functions
                    self.insert_step_function_name("default".to_string());
                    // Similar logic for steps...
                }
            }
            // Note: `export default (class { ... })` with parentheses is parsed by SWC
            // as Expr::Paren(ParenExpr { expr: Class(...) }), NOT as Expr::Class directly.
            // The declaration form `export default class { ... }` is handled in
            // visit_mut_export_default_decl above. The parenthesized expression form is
            // rare enough that we don't handle it here.
            _ => {}
        }

        expr.visit_mut_children_with(self);
    }

    fn visit_mut_module_decl(&mut self, decl: &mut ModuleDecl) {
        // ExportDecl is fully handled by visit_mut_export_decl, so just delegate
        // to default visitor which will call visit_mut_export_decl
        match decl {
            ModuleDecl::ExportDecl(_) => {
                decl.visit_mut_children_with(self);
            }
            _ => {
                decl.visit_mut_children_with(self);
            }
        }
    }

    fn visit_mut_object_lit(&mut self, obj_lit: &mut ObjectLit) {
        // When inside a workflow function, check each property for step functions
        if self.in_workflow_function {
            for prop in &mut obj_lit.props {
                if let PropOrSpread::Prop(boxed_prop) = prop {
                    // Get the property key first for naming
                    let prop_key = match &**boxed_prop {
                        Prop::KeyValue(kv) => match &kv.key {
                            PropName::Ident(ident) => Some(ident.sym.to_string()),
                            PropName::Str(s) => Some(s.value.to_string_lossy().to_string()),
                            _ => None,
                        },
                        Prop::Method(m) => match &m.key {
                            PropName::Ident(ident) => Some(ident.sym.to_string()),
                            PropName::Str(s) => Some(s.value.to_string_lossy().to_string()),
                            _ => None,
                        },
                        _ => None,
                    };

                    match &mut **boxed_prop {
                        Prop::KeyValue(kv_prop) => {
                            if let Some(_prop_name) = &prop_key {
                                match &mut *kv_prop.value {
                                    Expr::Arrow(arrow_expr) => {
                                        if self.has_step_directive_arrow(arrow_expr, false) {
                                            // Generate a unique name
                                            let generated_name = format!(
                                                "_anonymousStep{}",
                                                self.anonymous_fn_counter
                                            );
                                            self.anonymous_fn_counter += 1;
                                            self.insert_step_function_name(generated_name.clone());

                                            // Detect lexical `this` capture so we
                                            // can hoist as a regular function (step
                                            // mode) and `.bind(this)` the proxy
                                            // (workflow mode).
                                            let references_lexical_this =
                                                LexicalThisDetector::detect_in_arrow(arrow_expr);

                                            match self.mode {
                                                TransformMode::Step => {
                                                    // Hoist to module scope
                                                    let mut cloned_arrow = arrow_expr.clone();
                                                    self.remove_use_step_directive_arrow(
                                                        &mut cloned_arrow.body,
                                                    );

                                                    // Collect closure variables
                                                    let closure_vars = ClosureVariableCollector::collect_from_arrow_expr(&cloned_arrow, &self.module_imports, &self.declared_identifiers);

                                                    // Convert to function expression
                                                    let fn_expr = FnExpr {
                                                        ident: Some(Ident::new(
                                                            generated_name.clone().into(),
                                                            DUMMY_SP,
                                                            SyntaxContext::empty(),
                                                        )),
                                                        function: Box::new(Function {
                                                            this_param: None,
                                                            params: cloned_arrow
                                                                .params
                                                                .iter()
                                                                .map(|pat| Param {
                                                                    span: DUMMY_SP,
                                                                    decorators: vec![],
                                                                    pat: pat.clone(),
                                                                })
                                                                .collect(),
                                                            decorators: vec![],
                                                            span: cloned_arrow.span,
                                                            ctxt: SyntaxContext::empty(),
                                                            body: match *cloned_arrow.body {
                                                                arrow_block!(block,) => Some(block),
                                                                ArrowBody::Expr(expr) => {
                                                                    Some(fn_body(
                                                                        DUMMY_SP,
                                                                        SyntaxContext::empty(),
                                                                        vec![Stmt::Return(
                                                                            ReturnStmt {
                                                                                span: DUMMY_SP,
                                                                                arg: Some(expr),
                                                                            },
                                                                        )],
                                                                    ))
                                                                }
                                                            },
                                                            is_generator: false,
                                                            is_async: cloned_arrow.is_async,
                                                            type_params: cloned_arrow
                                                                .type_params
                                                                .clone(),
                                                            return_type: cloned_arrow
                                                                .return_type
                                                                .clone(),
                                                        }),
                                                    };

                                                    self.push_nested_step_function((
                                                        generated_name.clone(),
                                                        fn_expr,
                                                        arrow_expr.span,
                                                        closure_vars,
                                                        true, // Was an arrow function
                                                        self.current_workflow_function_name
                                                            .clone()
                                                            .unwrap_or_default(),
                                                        references_lexical_this,
                                                    ));

                                                    // Keep the original arrow with the directive
                                                    // stripped
                                                    self.remove_use_step_directive_arrow(
                                                        &mut arrow_expr.body,
                                                    );
                                                }
                                                TransformMode::Workflow => {
                                                    // Replace with step proxy reference
                                                    self.remove_use_step_directive_arrow(
                                                        &mut arrow_expr.body,
                                                    );
                                                    // Include parent workflow name in step ID
                                                    let parent_workflow = self
                                                        .current_workflow_function_name
                                                        .clone()
                                                        .unwrap_or_default();
                                                    let step_fn_name = self
                                                        .record_nested_step_name(
                                                            &generated_name,
                                                            &parent_workflow,
                                                            arrow_expr.span,
                                                        );
                                                    let step_id = self.create_id(
                                                        Some(&step_fn_name),
                                                        arrow_expr.span,
                                                        false,
                                                    );

                                                    // Collect closure variables
                                                    let closure_vars = ClosureVariableCollector::collect_from_arrow_expr(arrow_expr, &self.module_imports, &self.declared_identifiers);
                                                    *kv_prop.value = self
                                                        .create_step_proxy_reference_maybe_bound(
                                                            &step_id,
                                                            &closure_vars,
                                                            references_lexical_this,
                                                        );
                                                }
                                                TransformMode::Detect => {}
                                            }
                                        }
                                    }
                                    Expr::Fn(fn_expr)
                                        if self.has_step_directive(&fn_expr.function, false) => {
                                            // Generate a unique name
                                            let generated_name = format!(
                                                "_anonymousStep{}",
                                                self.anonymous_fn_counter
                                            );
                                            self.anonymous_fn_counter += 1;
                                            self.insert_step_function_name(generated_name.clone());

                                            match self.mode {
                                                TransformMode::Step => {
                                                    // Hoist to module scope
                                                    let mut cloned_fn = fn_expr.clone();
                                                    self.remove_use_step_directive(
                                                        &mut cloned_fn.function.body,
                                                    );

                                                    // Collect closure variables
                                                    let closure_vars = ClosureVariableCollector::collect_from_function(&cloned_fn.function, &self.module_imports, &self.declared_identifiers);

                                                    let hoisted_fn_expr = FnExpr {
                                                        ident: Some(Ident::new(
                                                            generated_name.clone().into(),
                                                            DUMMY_SP,
                                                            SyntaxContext::empty(),
                                                        )),
                                                        function: cloned_fn.function,
                                                    };

                                                    self.push_nested_step_function((
                                                        generated_name.clone(),
                                                        hoisted_fn_expr,
                                                        fn_expr.function.span,
                                                        closure_vars,
                                                        false, // Was a function expression
                                                        self.current_workflow_function_name
                                                            .clone()
                                                            .unwrap_or_default(),
                                                        false, /* Regular functions have their
                                                                * own `this` */
                                                    ));

                                                    // Keep the original function with the directive
                                                    // stripped
                                                    self.remove_use_step_directive(
                                                        &mut fn_expr.function.body,
                                                    );
                                                }
                                                TransformMode::Workflow => {
                                                    // Replace with step proxy reference
                                                    self.remove_use_step_directive(
                                                        &mut fn_expr.function.body,
                                                    );
                                                    // Include parent workflow name in step ID
                                                    let parent_workflow = self
                                                        .current_workflow_function_name
                                                        .clone()
                                                        .unwrap_or_default();
                                                    let step_fn_name = self
                                                        .record_nested_step_name(
                                                            &generated_name,
                                                            &parent_workflow,
                                                            fn_expr.function.span,
                                                        );
                                                    let step_id = self.create_id(
                                                        Some(&step_fn_name),
                                                        fn_expr.function.span,
                                                        false,
                                                    );

                                                    // Collect closure variables
                                                    let closure_vars = ClosureVariableCollector::collect_from_function(&fn_expr.function, &self.module_imports, &self.declared_identifiers);
                                                    *kv_prop.value = self
                                                        .create_step_proxy_reference(
                                                            &step_id,
                                                            &closure_vars,
                                                        );
                                                }
                                                TransformMode::Detect => {}
                                            }
                                        }
                                    _ => {}
                                }
                            }
                        }
                        Prop::Method(method_prop) => {
                            if let Some(_prop_name) = &prop_key
                                && self.has_step_directive(&method_prop.function, false) {
                                    // Generate a unique name
                                    let generated_name =
                                        format!("_anonymousStep{}", self.anonymous_fn_counter);
                                    self.anonymous_fn_counter += 1;
                                    self.insert_step_function_name(generated_name.clone());

                                    match self.mode {
                                        TransformMode::Step => {
                                            // Convert method to function and hoist
                                            let mut cloned_function = method_prop.function.clone();
                                            self.remove_use_step_directive(
                                                &mut cloned_function.body,
                                            );

                                            // Collect closure variables
                                            let closure_vars =
                                                ClosureVariableCollector::collect_from_function(
                                                    &cloned_function,
                                                    &self.module_imports,
                                                    &self.declared_identifiers,
                                                );

                                            let fn_expr = FnExpr {
                                                ident: Some(Ident::new(
                                                    generated_name.clone().into(),
                                                    DUMMY_SP,
                                                    SyntaxContext::empty(),
                                                )),
                                                function: cloned_function,
                                            };

                                            self.push_nested_step_function((
                                                generated_name.clone(),
                                                fn_expr,
                                                method_prop.function.span,
                                                closure_vars,
                                                false, // Was a method
                                                self.current_workflow_function_name
                                                    .clone()
                                                    .unwrap_or_default(),
                                                false, // Methods have their own `this`
                                            ));

                                            // Keep the original method with the directive stripped
                                            self.remove_use_step_directive(
                                                &mut method_prop.function.body,
                                            );
                                        }
                                        TransformMode::Workflow => {
                                            // Replace with step proxy reference
                                            self.remove_use_step_directive(
                                                &mut method_prop.function.body,
                                            );
                                            // Include parent workflow name in step ID
                                            let parent_workflow = self
                                                .current_workflow_function_name
                                                .clone()
                                                .unwrap_or_default();
                                            let step_fn_name = self.record_nested_step_name(
                                                &generated_name,
                                                &parent_workflow,
                                                method_prop.function.span,
                                            );
                                            let step_id = self.create_id(
                                                Some(&step_fn_name),
                                                method_prop.function.span,
                                                false,
                                            );

                                            // Collect closure variables
                                            let closure_vars =
                                                ClosureVariableCollector::collect_from_function(
                                                    &method_prop.function,
                                                    &self.module_imports,
                                                    &self.declared_identifiers,
                                                );

                                            // Replace method with property pointing to proxy
                                            **boxed_prop = Prop::KeyValue(KeyValueProp {
                                                key: method_prop.key.clone(),
                                                value: Box::new(self.create_step_proxy_reference(
                                                    &step_id,
                                                    &closure_vars,
                                                )),
                                            });
                                        }
                                        TransformMode::Detect => {}
                                    }
                                }
                        }
                        _ => {}
                    }
                }
            }
        }

        // Always continue visiting children
        obj_lit.visit_mut_children_with(self);
    }

    noop_visit_mut_type!();
}

/// Fast byte-level pre-check before running [`StepTransform`].
///
/// Mirrors `@workflow/builders`'s `turbopackContentPattern` / `detectWorkflowPatterns`
/// plus common directive typos so that non-workflow modules skip AST traversal completely.
pub fn may_contain_workflow_syntax(source: &str) -> bool {
    source.contains("use workflow")
        || source.contains("use step")
        || source.contains("WORKFLOW_SERIALIZE")
        || source.contains("WORKFLOW_DESERIALIZE")
        || source.contains("workflow-serialize")
        || source.contains("workflow-deserialize")
}

/// Structured representation of the `/**__internal_workflows{...}*/` metadata
/// emitted by [`StepTransform`].
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WorkflowModuleManifest {
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub workflows: std::collections::BTreeMap<
        String,
        std::collections::BTreeMap<String, WorkflowManifestEntry>,
    >,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub steps:
        std::collections::BTreeMap<String, std::collections::BTreeMap<String, StepManifestEntry>>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub classes:
        std::collections::BTreeMap<String, std::collections::BTreeMap<String, ClassManifestEntry>>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowManifestEntry {
    pub workflow_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepManifestEntry {
    pub step_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassManifestEntry {
    pub class_id: String,
}

impl WorkflowModuleManifest {
    pub fn has_workflows(&self) -> bool {
        !self.workflows.is_empty()
    }

    pub fn has_steps(&self) -> bool {
        !self.steps.is_empty()
    }

    pub fn has_classes(&self) -> bool {
        !self.classes.is_empty()
    }

    pub fn is_empty(&self) -> bool {
        self.workflows.is_empty() && self.steps.is_empty() && self.classes.is_empty()
    }

    pub fn merge(&mut self, other: WorkflowModuleManifest) {
        for (file, entries) in other.workflows {
            self.workflows.entry(file).or_default().extend(entries);
        }
        for (file, entries) in other.steps {
            self.steps.entry(file).or_default().extend(entries);
        }
        for (file, entries) in other.classes {
            self.classes.entry(file).or_default().extend(entries);
        }
    }
}

const INTERNAL_WORKFLOWS_PREFIX: &str = "/**__internal_workflows";
const INTERNAL_WORKFLOWS_SUFFIX: &str = "*/";

/// Extracts the [`WorkflowModuleManifest`] emitted by [`StepTransform`] directly from a
/// transformed SWC [`Program`], without re-parsing source text.
pub fn parse_workflow_manifest(program: &Program) -> Option<WorkflowModuleManifest> {
    let extract_from_stmt = |stmt: &Stmt| -> Option<WorkflowModuleManifest> {
        let Stmt::Expr(ExprStmt { expr, .. }) = stmt else {
            return None;
        };
        let Expr::Lit(Lit::Str(str_lit)) = &**expr else {
            return None;
        };
        let text = str_lit.value.to_string_lossy();
        let json = text
            .strip_prefix(INTERNAL_WORKFLOWS_PREFIX)?
            .strip_suffix(INTERNAL_WORKFLOWS_SUFFIX)?;
        serde_json::from_str(json).ok()
    };

    match program {
        Program::Module(module) => module.body.iter().find_map(|item| match item {
            ModuleItem::Stmt(stmt) => extract_from_stmt(stmt),
            _ => None,
        }),
        Program::Script(script) => script.body.iter().find_map(extract_from_stmt),
    }
}
