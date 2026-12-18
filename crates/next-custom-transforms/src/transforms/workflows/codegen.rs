use swc_core::{
    common::{DUMMY_SP, SyntaxContext},
    ecma::ast::*,
    quote,
};

use super::naming::sanitize_ident_part;

pub const CLASS_EXPR_IIFE_PARAM: &str = "__wf_cls";
pub const STEP_REGISTRY_KEY: &str = "@workflow/core//registeredSteps";
pub const CLASS_REGISTRY_KEY: &str = "workflow-class-registry";

pub fn ident(name: &str) -> Ident {
    Ident::new(name.into(), DUMMY_SP, SyntaxContext::empty())
}

pub fn ident_expr(name: &str) -> Box<Expr> {
    Box::new(Expr::Ident(ident(name)))
}

pub fn str_lit(value: &str) -> Expr {
    Expr::Lit(Lit::Str(Str {
        span: DUMMY_SP,
        value: value.into(),
        raw: None,
    }))
}

pub fn member(obj: Box<Expr>, prop: &str) -> Box<Expr> {
    Box::new(Expr::Member(MemberExpr {
        span: DUMMY_SP,
        obj,
        prop: MemberProp::Ident(IdentName::new(prop.into(), DUMMY_SP)),
    }))
}

pub fn computed_member(obj: Box<Expr>, name: &str) -> Box<Expr> {
    Box::new(Expr::Member(MemberExpr {
        span: DUMMY_SP,
        obj,
        prop: MemberProp::Computed(ComputedPropName {
            span: DUMMY_SP,
            expr: Box::new(str_lit(name)),
        }),
    }))
}

/// `Object.getOwnPropertyDescriptor(target, "name").get`
pub fn getter_ref(target: Expr, name: &str) -> Expr {
    let name_lit = str_lit(name);
    quote!(
        "Object.getOwnPropertyDescriptor($target, $name).get" as Expr,
        target: Expr = target,
        name: Expr = name_lit,
    )
}

/// `var <name> = <init>;` or `const <name> = <init>;`
pub fn var_decl_stmt(kind: VarDeclKind, name: &str, init: Expr) -> Stmt {
    Stmt::Decl(Decl::Var(Box::new(VarDecl {
        span: DUMMY_SP,
        ctxt: SyntaxContext::empty(),
        kind,
        declare: false,
        decls: vec![VarDeclarator {
            span: DUMMY_SP,
            name: Pat::Ident(BindingIdent {
                id: ident(name),
                type_ann: None,
            }),
            init: Some(Box::new(init)),
            definite: false,
        }],
    })))
}

/// `Object.defineProperty(target, "name", { value: "<name>", configurable: true });`
pub fn define_name_stmt(target: Expr, name: &str) -> Stmt {
    let name_lit = str_lit(name);
    quote!(
        r#"Object.defineProperty($target, "name", { value: $name, configurable: true });"# as Stmt,
        target: Expr = target,
        name: Expr = name_lit,
    )
}

/// `var <sym_var> = Symbol.for("<key>"), <reg_var> = globalThis[<sym_var>] ||
/// (globalThis[<sym_var>] = new Map())[, <extra>];`
pub fn registry_lookup_stmt(sym_var: &str, reg_var: &str, key: &str, extra_vars: &[&str]) -> Stmt {
    let sym = ident(sym_var);
    let reg = ident(reg_var);
    let key_lit = str_lit(key);
    let mut stmt = quote!(
        "var $sym = Symbol.for($key), $reg = globalThis[$sym] || (globalThis[$sym] = new Map());"
            as Stmt,
        sym = sym,
        reg = reg,
        key: Expr = key_lit,
    );
    if !extra_vars.is_empty()
        && let Stmt::Decl(Decl::Var(var_decl)) = &mut stmt
    {
        for name in extra_vars {
            var_decl.decls.push(VarDeclarator {
                span: DUMMY_SP,
                name: Pat::Ident(BindingIdent {
                    id: ident(name),
                    type_ann: None,
                }),
                init: None,
                definite: false,
            });
        }
    }
    stmt
}

/// Step registration statements targeting an already-initialized registry variable `reg_var`.
pub fn step_registration_stmts(
    reg_var: &str,
    fn_ref: Expr,
    step_id: Expr,
    fn_name: &str,
) -> Vec<Stmt> {
    let reg = ident(reg_var);
    let name_lit = str_lit(fn_name);
    vec![
        quote!("$reg.set($id, $fn_ref);" as Stmt, reg = reg, id: Expr = step_id.clone(), fn_ref: Expr = fn_ref.clone()),
        quote!("$fn_ref.stepId = $id;" as Stmt, fn_ref: Expr = fn_ref.clone(), id: Expr = step_id),
        quote!(
            r#"Object.defineProperty($fn_ref, "name", { value: $name, configurable: true });"#
                as Stmt,
            fn_ref: Expr = fn_ref,
            name: Expr = name_lit,
        ),
    ]
}

/// Class serialization registration statements targeting an already-initialized `reg_var`.
pub fn class_registration_stmts(reg_var: &str, cls_ref: Expr, class_id: Expr) -> Vec<Stmt> {
    let reg = ident(reg_var);
    vec![
        quote!("$reg.set($id, $cls);" as Stmt, reg = reg, id: Expr = class_id.clone(), cls: Expr = cls_ref.clone()),
        quote!(
            r#"if (!Object.prototype.hasOwnProperty.call($cls, "classId")) Object.defineProperty($cls, "classId", { value: $id, writable: false, enumerable: false, configurable: false });"#
                as Stmt,
            cls: Expr = cls_ref,
            id: Expr = class_id,
        ),
    ]
}

/// Self-contained inline IIFE registering a step function in the global step registry.
pub fn inline_step_registration(step_id: &str, fn_ref: Expr, fn_name: &str) -> Stmt {
    let id_lit = str_lit(step_id);
    let name_lit = str_lit(fn_name);
    quote!(
        r#"(function(__wf_fn, __wf_id) {
            var __wf_sym = Symbol.for("@workflow/core//registeredSteps"),
                __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
            __wf_reg.set(__wf_id, __wf_fn);
            __wf_fn.stepId = __wf_id;
            Object.defineProperty(__wf_fn, "name", { value: $name, configurable: true });
        })($fn_ref, $id);"# as Stmt,
        name: Expr = name_lit,
        fn_ref: Expr = fn_ref,
        id: Expr = id_lit,
    )
}

/// Self-contained inline IIFE registering a class in the global serialization class registry.
pub fn inline_class_registration(class_ref: &str, class_id: &str) -> Stmt {
    let cls = ident(class_ref);
    let id_lit = str_lit(class_id);
    quote!(
        r#"(function(__wf_cls, __wf_id) {
            var __wf_sym = Symbol.for("workflow-class-registry"),
                __wf_reg = globalThis[__wf_sym] || (globalThis[__wf_sym] = new Map());
            __wf_reg.set(__wf_id, __wf_cls);
            if (!Object.prototype.hasOwnProperty.call(__wf_cls, "classId")) Object.defineProperty(__wf_cls, "classId", { value: __wf_id, writable: false, enumerable: false, configurable: false });
        })($cls, $id);"# as Stmt,
        cls = cls,
        id: Expr = id_lit,
    )
}

/// Self-contained inline IIFE reading `closureVars` from `WORKFLOW_STEP_CONTEXT_STORAGE`.
pub fn inline_get_closure_vars() -> Expr {
    quote!(
        r#"(function() {
            var __wf_ctx = globalThis[Symbol.for("WORKFLOW_STEP_CONTEXT_STORAGE")],
                __wf_store = __wf_ctx && __wf_ctx.getStore();
            if (!__wf_store) throw new Error("Closure variables can only be accessed inside a step function");
            return __wf_store.closureVars || {};
        })()"# as Expr
    )
}

/// `const { a, b } = (function() { ... })();`
pub fn closure_destructure_stmt(closure_vars: &[String]) -> Stmt {
    let props = closure_vars
        .iter()
        .map(|v| {
            ObjectPatProp::Assign(AssignPatProp {
                span: DUMMY_SP,
                key: BindingIdent {
                    id: ident(v),
                    type_ann: None,
                },
                value: None,
            })
        })
        .collect();
    Stmt::Decl(Decl::Var(Box::new(VarDecl {
        span: DUMMY_SP,
        ctxt: SyntaxContext::empty(),
        kind: VarDeclKind::Const,
        declare: false,
        decls: vec![VarDeclarator {
            span: DUMMY_SP,
            name: Pat::Object(ObjectPat {
                span: DUMMY_SP,
                props,
                optional: false,
                type_ann: None,
            }),
            init: Some(Box::new(inline_get_closure_vars())),
            definite: false,
        }],
    })))
}

/// `globalThis[Symbol.for("WORKFLOW_USE_STEP")](step_id)`
pub fn step_initializer(step_id: &str) -> Expr {
    let id_lit = str_lit(step_id);
    quote!(
        r#"globalThis[Symbol.for("WORKFLOW_USE_STEP")]($id)"# as Expr,
        id: Expr = id_lit,
    )
}

/// `globalThis[Symbol.for("WORKFLOW_USE_STEP")](step_id[, () => ({ ... })])[.bind(this)]`
pub fn step_proxy_reference(step_id: &str, closure_vars: &[String], bind_this: bool) -> Expr {
    let mut proxy = step_initializer(step_id);
    if !closure_vars.is_empty()
        && let Expr::Call(call) = &mut proxy
    {
        let closure_obj = Expr::Object(ObjectLit {
            span: DUMMY_SP,
            props: closure_vars
                .iter()
                .map(|v| PropOrSpread::Prop(Box::new(Prop::Shorthand(ident(v)))))
                .collect(),
        });
        call.args.push(ExprOrSpread {
            spread: None,
            expr: Box::new(Expr::Arrow(ArrowExpr {
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                params: vec![],
                body: Box::new(ArrowFunctionBody::Expr(Box::new(closure_obj))),
                is_async: false,
                is_generator: false,
                type_params: None,
                return_type: None,
            })),
        });
    }
    if bind_this {
        quote!("$proxy.bind(this)" as Expr, proxy: Expr = proxy)
    } else {
        proxy
    }
}

/// `globalThis[Symbol.for("WORKFLOW_USE_STEP")](step_id)(...params)`
pub fn step_proxy_call(step_id: &str, params: impl IntoIterator<Item = ExprOrSpread>) -> Expr {
    Expr::Call(CallExpr {
        span: DUMMY_SP,
        ctxt: SyntaxContext::empty(),
        callee: Callee::Expr(Box::new(step_initializer(step_id))),
        args: params.into_iter().collect(),
        type_args: None,
    })
}

/// `throw new Error("You attempted to execute workflow <name> function directly. To start a
/// workflow, use start(<start_arg>) from workflow/api");`
pub fn workflow_direct_call_error_stmt(name: &str, start_arg: &str) -> Stmt {
    let msg = str_lit(&format!(
        "You attempted to execute workflow {name} function directly. To start a workflow, use \
         start({start_arg}) from workflow/api"
    ));
    quote!("throw new Error($msg);" as Stmt, msg: Expr = msg)
}

/// `<fn_name>.workflowId = "<workflow_id>";`
pub fn workflow_id_assignment(fn_name: &str, workflow_id: &str) -> Stmt {
    let fn_id = ident(fn_name);
    let id_lit = str_lit(workflow_id);
    quote!("$fn_id.workflowId = $id;" as Stmt, fn_id = fn_id, id: Expr = id_lit)
}

/// `globalThis.__private_workflows.set("<workflow_id>", <fn_ref>);`
pub fn workflow_registration(workflow_id: &str, fn_ref: Expr) -> Stmt {
    let id_lit = str_lit(workflow_id);
    quote!(
        "globalThis.__private_workflows.set($id, $fn_ref);" as Stmt,
        id: Expr = id_lit,
        fn_ref: Expr = fn_ref,
    )
}

/// Emits `<class_ref>.<method>.workflowId = "<id>"` plus optional `__private_workflows.set(...)`.
pub fn static_workflow_stmts(
    class_ref: &str,
    method_name: &str,
    workflow_id: &str,
    register_in_vm: bool,
) -> Vec<Stmt> {
    let member_ref = member(ident_expr(class_ref), method_name);
    let Expr::Member(target) = *member(member_ref.clone(), "workflowId") else {
        unreachable!()
    };
    let mut stmts = vec![Stmt::Expr(ExprStmt {
        span: DUMMY_SP,
        expr: Box::new(Expr::Assign(AssignExpr {
            span: DUMMY_SP,
            op: AssignOp::Assign,
            left: AssignTarget::Simple(SimpleAssignTarget::Member(target)),
            right: Box::new(str_lit(workflow_id)),
        })),
    })];
    if register_in_vm {
        stmts.push(workflow_registration(workflow_id, *member_ref));
    }
    stmts
}

/// `<target> = globalThis[Symbol.for("WORKFLOW_USE_STEP")]("<step_id>");`
pub fn class_step_proxy_assignment(
    class_ref: &str,
    method_name: &str,
    step_id: &str,
    is_static: bool,
) -> Stmt {
    let target = if is_static {
        member(ident_expr(class_ref), method_name)
    } else {
        computed_member(member(ident_expr(class_ref), "prototype"), method_name)
    };
    let Expr::Member(target) = *target else {
        unreachable!()
    };
    Stmt::Expr(ExprStmt {
        span: DUMMY_SP,
        expr: Box::new(Expr::Assign(AssignExpr {
            span: DUMMY_SP,
            op: AssignOp::Assign,
            left: AssignTarget::Simple(SimpleAssignTarget::Member(target)),
            right: Box::new(step_initializer(step_id)),
        })),
    })
}

/// Workflow mode: redefine a stripped getter step via `Object.defineProperty`.
pub fn class_getter_step_definition(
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
    let var_decl = var_decl_stmt(VarDeclKind::Var, &var_name, step_initializer(step_id));
    let target = if is_static {
        *ident_expr(class_ref)
    } else {
        *member(ident_expr(class_ref), "prototype")
    };
    let getter_lit = str_lit(getter_name);
    let var_id = ident(&var_name);
    let define = if is_static {
        quote!(
            "Object.defineProperty($target, $getter, { get() { return $var_id(); }, configurable: true, enumerable: false });"
                as Stmt,
            target: Expr = target,
            getter: Expr = getter_lit,
            var_id = var_id,
        )
    } else {
        quote!(
            "Object.defineProperty($target, $getter, { get() { return $var_id.call(this); }, configurable: true, enumerable: false });"
                as Stmt,
            target: Expr = target,
            getter: Expr = getter_lit,
            var_id = var_id,
        )
    };
    vec![var_decl, define]
}

/// Converts a function parameter pattern into a matching argument expression for proxy forwarding.
pub fn pat_to_expr(pat: &Pat) -> Expr {
    match pat {
        Pat::Ident(id) => Expr::Ident(ident(id.id.sym.as_str())),
        Pat::Object(obj) => Expr::Object(ObjectLit {
            span: DUMMY_SP,
            props: obj
                .props
                .iter()
                .filter_map(|p| match p {
                    ObjectPatProp::KeyValue(kv) => {
                        let key = match &kv.key {
                            PropName::Ident(id) => {
                                PropName::Ident(IdentName::new(id.sym.clone(), DUMMY_SP))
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
                            PropName::Computed(_) => return None,
                        };
                        Some(PropOrSpread::Prop(Box::new(Prop::KeyValue(KeyValueProp {
                            key,
                            value: Box::new(pat_to_expr(&kv.value)),
                        }))))
                    }
                    ObjectPatProp::Assign(assign) => Some(PropOrSpread::Prop(Box::new(
                        Prop::Shorthand(ident(assign.key.sym.as_str())),
                    ))),
                    ObjectPatProp::Rest(rest) => Some(PropOrSpread::Spread(SpreadElement {
                        dot3_token: DUMMY_SP,
                        expr: Box::new(pat_to_expr(&rest.arg)),
                    })),
                })
                .collect(),
        }),
        Pat::Array(arr) => Expr::Array(ArrayLit {
            span: DUMMY_SP,
            elems: arr
                .elems
                .iter()
                .map(|elem| {
                    elem.as_ref().map(|p| ExprOrSpread {
                        spread: None,
                        expr: Box::new(pat_to_expr(p)),
                    })
                })
                .collect(),
        }),
        Pat::Rest(rest) => pat_to_expr(&rest.arg),
        Pat::Assign(assign) => pat_to_expr(&assign.left),
        _ => Expr::Lit(Lit::Null(Null { span: DUMMY_SP })),
    }
}

pub fn params_to_args<'a>(pats: impl IntoIterator<Item = &'a Pat>) -> Vec<ExprOrSpread> {
    pats.into_iter()
        .map(|pat| ExprOrSpread {
            spread: matches!(pat, Pat::Rest(_)).then_some(DUMMY_SP),
            expr: Box::new(pat_to_expr(pat)),
        })
        .collect()
}

/// Converts an `ArrowExpr` into a `FnExpr` for step hoisting.
pub fn arrow_to_fn_expr(name: Option<&str>, arrow: &ArrowExpr) -> FnExpr {
    let body = match &*arrow.body {
        ArrowFunctionBody::FunctionBody(block) => block.clone(),
        ArrowFunctionBody::Expr(expr) => FunctionBody {
            span: DUMMY_SP,
            stmts: vec![Stmt::Return(ReturnStmt {
                span: DUMMY_SP,
                arg: Some(expr.clone()),
            })],
        },
    };
    FnExpr {
        ident: name.map(ident),
        function: Box::new(Function {
            this_param: None,
            params: arrow
                .params
                .iter()
                .map(|pat| Param {
                    span: DUMMY_SP,
                    decorators: vec![],
                    pat: pat.clone(),
                })
                .collect(),
            decorators: vec![],
            span: arrow.span,
            ctxt: SyntaxContext::empty(),
            body: Some(body),
            is_generator: arrow.is_generator,
            is_async: arrow.is_async,
            type_params: arrow.type_params.clone(),
            return_type: arrow.return_type.clone(),
        }),
    }
}

/// Converts a hoisted `FnExpr` back into an `ArrowExpr`.
pub fn fn_expr_to_arrow(fn_expr: &FnExpr) -> ArrowExpr {
    let body = match &fn_expr.function.body {
        Some(block) if block.stmts.len() == 1 => match &block.stmts[0] {
            Stmt::Return(ReturnStmt { arg: Some(arg), .. }) => ArrowFunctionBody::Expr(arg.clone()),
            _ => ArrowFunctionBody::FunctionBody(block.clone()),
        },
        Some(block) => ArrowFunctionBody::FunctionBody(block.clone()),
        None => ArrowFunctionBody::FunctionBody(FunctionBody {
            span: DUMMY_SP,
            stmts: vec![],
        }),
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
        body: Box::new(body),
        is_async: fn_expr.function.is_async,
        is_generator: fn_expr.function.is_generator,
        type_params: fn_expr.function.type_params.clone(),
        return_type: fn_expr.function.return_type.clone(),
    }
}
