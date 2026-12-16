use anyhow::Result;
use rustc_hash::{FxHashMap, FxHashSet};
use swc_core::{
    common::{BytePos, GLOBALS, Span, Spanned, SyntaxContext, comments::Comments},
    ecma::{
        ast::*,
        utils::find_pat_ids,
        visit::{
            AstParentKind, Visit, VisitWith,
            fields::{
                ExportDeclField, ModuleDeclField, ModuleField, ModuleItemField, StmtField,
                VarDeclField,
            },
            noop_visit_type,
        },
    },
};
use turbo_rcstr::RcStr;
use turbo_tasks::{FxIndexMap, ResolvedVc, Vc};
use turbopack_core::{
    module_graph::split_modules::{DeclarationGraph, ImportDeclUsers, OptionDeclarationGraph},
    reference::ModuleReference,
};

use crate::{
    EcmascriptModuleAsset, EcmascriptParsable,
    analyzer::graph::EvalContext,
    ast_path_trie::{AstPathId, AstPathTrie},
    chunk::{EcmascriptChunkPlaceable, EcmascriptExports},
    code_gen::{CodeGen, CodeGens},
    directive::parse_module_turbopack_directives,
    magic_identifier::MAGIC_IDENTIFIER_DEFAULT_EXPORT_ATOM,
    parse::ParseResult,
    references::esm::{EsmExport, base::ReferencedAsset},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum DeclLocation {
    BodyItem(u32),
    VarDeclarator { body_idx: u32, decl_idx: u32 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FreshKind {
    None,
    /// `function`, pure `class`, `() => {}`, `{ ... }`: guaranteed fresh non-primitive object/fn.
    FreshObjOrFn,
    /// `/*#__PURE__*/ fn(...)` or `/*#__PURE__*/ new C(...)`.
    PureCall,
}

#[derive(Debug, Clone)]
pub(crate) struct DeclUnit {
    pub location: DeclLocation,
    /// Top-level bindings declared by this unit.
    pub bindings: Vec<(Id, Span)>,
    pub is_mutated: bool,
    pub reads_unresolved: bool,
    pub reads_import: bool,
    /// True only when this unit initializes a single immutable primitive literal (never a mutable
    /// object, array, function, class, or alias).
    is_primitive_const: bool,
    fresh_kind: FreshKind,
}

/// Complete declaration-level layout of a parsed ESM module.
///
/// Computed synchronously from the module's AST + `EvalContext` + `Comments`, so both
/// `declaration_graph` and `EcmascriptModuleSplitPart` code generation agree on every
/// `decl_idx -> (DeclLocation, Id, Span, is_mutated)` mapping without serializing SWC
/// `SyntaxContext`s across `turbo_tasks`.
pub(crate) struct ModuleDeclarationLayout {
    pub units: Vec<DeclUnit>,
    pub location_to_unit: FxHashMap<DeclLocation, u32>,
    pub dependencies: Vec<Vec<u32>>,
    pub initialization: Vec<u32>,
    pub exports: Vec<(RcStr, u32)>,
}

/// Extract `(body_idx, Option<top_level_var_decl_idx>)` from an [`AstPathId`] in `trie`.
pub(crate) fn extract_body_and_var_decl(
    trie: &AstPathTrie,
    path: AstPathId,
) -> Option<(u32, Option<u32>)> {
    // Collect path from root down (max needed depth near root is small, usually <= 6).
    let rev: Vec<AstParentKind> = trie.iter_rev(path).collect();
    if rev.is_empty() {
        return None;
    }

    // Find the outermost `ModuleField::Body(idx)` (closest to the end of `rev`, i.e., root).
    let body_pos = rev
        .iter()
        .rposition(|k| matches!(k, AstParentKind::Module(ModuleField::Body(_))))?;
    let AstParentKind::Module(ModuleField::Body(body_idx)) = rev[body_pos] else {
        unreachable!();
    };

    // Check if the statement at `body_idx` is a top-level `VarDecl` or `ExportDecl(VarDecl)`
    // and extract its `VarDeclField::Decls(j)` index.
    // Path from root looks like:
    //   Module(Body(i)) -> ModuleItem(Stmt) -> Stmt(Decl) -> Decl(Var) -> VarDecl(Decls(j))
    // or:
    //   Module(Body(i)) -> ModuleItem(ModuleDecl) -> ModuleDecl(ExportDecl) -> ExportDecl(Decl) ->
    // Decl(Var) -> VarDecl(Decls(j))
    let var_decl_idx = if body_pos >= 4
        && matches!(
            rev[body_pos - 1],
            AstParentKind::ModuleItem(ModuleItemField::Stmt)
        )
        && matches!(rev[body_pos - 2], AstParentKind::Stmt(StmtField::Decl))
        && matches!(rev[body_pos - 3], AstParentKind::Decl(_))
        && let AstParentKind::VarDecl(VarDeclField::Decls(j)) = rev[body_pos - 4]
    {
        Some(j as u32)
    } else if body_pos >= 5
        && matches!(
            rev[body_pos - 1],
            AstParentKind::ModuleItem(ModuleItemField::ModuleDecl)
        )
        && matches!(
            rev[body_pos - 2],
            AstParentKind::ModuleDecl(ModuleDeclField::ExportDecl)
        )
        && matches!(
            rev[body_pos - 3],
            AstParentKind::ExportDecl(ExportDeclField::Decl)
        )
        && matches!(rev[body_pos - 4], AstParentKind::Decl(_))
        && let AstParentKind::VarDecl(VarDeclField::Decls(j)) = rev[body_pos - 5]
    {
        Some(j as u32)
    } else {
        None
    };

    Some((body_idx as u32, var_decl_idx))
}

fn has_pure_annotation(span: Span, comments: &dyn Comments) -> bool {
    span.lo == BytePos::PURE || comments.has_flag(span.lo, "PURE")
}

/// Check whether `path` falls inside the statements (and, for split multi-declarator `VarDecl`s,
/// the specific declarator) kept by a split part.
pub(crate) fn is_ast_path_kept(
    trie: &AstPathTrie,
    path: AstPathId,
    kept_body_indices: &FxHashSet<u32>,
    kept_var_decls: &FxHashMap<u32, FxHashSet<u32>>,
) -> bool {
    let Some((body_idx, var_decl_idx)) = extract_body_and_var_decl(trie, path) else {
        return true;
    };
    if !kept_body_indices.contains(&body_idx) {
        return false;
    }
    if let Some(decl_idx) = var_decl_idx
        && let Some(kept_decls) = kept_var_decls.get(&body_idx)
    {
        return kept_decls.contains(&decl_idx);
    }
    true
}

/// Lightweight O(1) lookup of the `binding_idx`-th `(Id, Span)` declared at `(body_idx,
/// var_decl_idx)` in `module`, used during split-part codegen so `prepare_split_part_program`
/// never needs to re-run full `build_declaration_layout` analysis.
pub(crate) fn extract_binding_at_location(
    module: &Module,
    body_idx: u32,
    var_decl_idx: Option<u32>,
    binding_idx: u32,
) -> Option<(Id, Span)> {
    let item = module.body.get(body_idx as usize)?;
    let b_idx = binding_idx as usize;
    match (item, var_decl_idx) {
        (ModuleItem::Stmt(Stmt::Decl(Decl::Var(v))), Some(d_idx))
        | (
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl {
                decl: Decl::Var(v), ..
            })),
            Some(d_idx),
        ) => {
            let d = v.decls.get(d_idx as usize)?;
            let ids = find_pat_ids::<_, Id>(&d.name);
            ids.into_iter().nth(b_idx).map(|id| (id, d.span()))
        }
        (ModuleItem::Stmt(Stmt::Decl(Decl::Fn(f))), None)
        | (
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl {
                decl: Decl::Fn(f), ..
            })),
            None,
        ) => (b_idx == 0).then(|| (f.ident.to_id(), f.ident.span)),
        (ModuleItem::Stmt(Stmt::Decl(Decl::Class(c))), None)
        | (
            ModuleItem::ModuleDecl(ModuleDecl::ExportDecl(ExportDecl {
                decl: Decl::Class(c),
                ..
            })),
            None,
        ) => (b_idx == 0).then(|| (c.ident.to_id(), c.ident.span)),
        (ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(edd)), None) => {
            if b_idx != 0 {
                return None;
            }
            match &edd.decl {
                DefaultDecl::Fn(f) => Some(match &f.ident {
                    Some(ident) => (ident.to_id(), ident.span),
                    None => (
                        (
                            MAGIC_IDENTIFIER_DEFAULT_EXPORT_ATOM.clone(),
                            SyntaxContext::empty(),
                        ),
                        edd.span,
                    ),
                }),
                DefaultDecl::Class(c) => Some(match &c.ident {
                    Some(ident) => (ident.to_id(), ident.span),
                    None => (
                        (
                            MAGIC_IDENTIFIER_DEFAULT_EXPORT_ATOM.clone(),
                            SyntaxContext::empty(),
                        ),
                        edd.span,
                    ),
                }),
                DefaultDecl::TsInterfaceDecl(_) => None,
            }
        }
        (ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(ede)), None) => {
            (b_idx == 0).then(|| {
                (
                    (
                        MAGIC_IDENTIFIER_DEFAULT_EXPORT_ATOM.clone(),
                        SyntaxContext::empty(),
                    ),
                    ede.span,
                )
            })
        }
        (ModuleItem::Stmt(stmt), None) => {
            let mut collector = NestedVarCollector { ids: Vec::new() };
            stmt.visit_with(&mut collector);
            collector.ids.into_iter().nth(b_idx)
        }
        _ => None,
    }
}

pub(crate) fn is_pure_class_decl(class: &Class) -> bool {
    is_pure_class(class)
}

/// Initializers whose bodies do not evaluate at top-level (so removing an unused import referenced
/// only inside them cannot cause a `ReferenceError` even when minification is disabled).
pub(crate) fn is_pure_decl_init_for_usage(expr: &Expr) -> bool {
    match expr.unwrap_parens() {
        Expr::Lit(_) | Expr::Fn(_) | Expr::Arrow(_) => true,
        Expr::Class(c) => is_pure_class(&c.class),
        _ => false,
    }
}

fn is_pure_class(class: &Class) -> bool {
    class.super_class.is_none()
        && class.decorators.is_empty()
        && class.body.iter().all(|member| match member {
            ClassMember::Constructor(_) | ClassMember::Empty(_) => true,
            ClassMember::Method(m) => {
                !matches!(m.key, PropName::Computed(_)) && m.function.decorators.is_empty()
            }
            ClassMember::PrivateMethod(m) => m.function.decorators.is_empty(),
            ClassMember::ClassProp(p) => {
                !p.is_static && !matches!(p.key, PropName::Computed(_)) && p.decorators.is_empty()
            }
            ClassMember::PrivateProp(p) => !p.is_static && p.decorators.is_empty(),
            _ => false,
        })
}

fn is_pure_class_for_attach(class: &Class) -> bool {
    is_pure_class(class)
        && class.body.iter().all(|member| {
            !matches!(
                member,
                ClassMember::Method(m)
                    if m.is_static && matches!(m.kind, MethodKind::Getter | MethodKind::Setter)
            )
        })
}

fn is_fresh_object_for_attach(obj: &ObjectLit) -> bool {
    obj.props.iter().all(|p| {
        let PropOrSpread::Prop(prop) = p else {
            return false;
        };
        match &**prop {
            Prop::KeyValue(kv) => !is_proto_prop_name(&kv.key),
            Prop::Shorthand(_) | Prop::Method(_) => true,
            _ => false,
        }
    })
}

fn is_proto_prop_name(key: &PropName) -> bool {
    match key {
        PropName::Ident(id) => id.sym == "__proto__",
        PropName::Str(s) => s.value == "__proto__",
        _ => false,
    }
}

fn is_directive(item: &ModuleItem) -> bool {
    matches!(
        item,
        ModuleItem::Stmt(Stmt::Expr(ExprStmt {
            expr,
            ..
        })) if matches!(&**expr, Expr::Lit(Lit::Str(_)))
    )
}

#[allow(clippy::too_many_arguments)]
fn is_pure_expr(
    expr: &Expr,
    comments: &dyn Comments,
    eval_context: &EvalContext,
    binding_to_unit: &FxHashMap<Id, u32>,
    is_hoisted_fn: &[bool],
    current_unit: u32,
    unresolved_ctxt: SyntaxContext,
    pure_calls: &mut FxIndexMap<u32, Vec<u32>>,
    eager_local_reads: &mut Vec<u32>,
    eager_import_read: &mut bool,
    depth: u8,
) -> bool {
    if depth == 0 {
        return false;
    }
    let next_depth = depth - 1;
    let expr = expr.unwrap_parens();
    match expr {
        Expr::Lit(_) | Expr::Fn(_) | Expr::Arrow(_) => true,
        Expr::Class(c) => is_pure_class(&c.class),
        Expr::Ident(id) => {
            let ident_id = id.to_id();
            if eval_context.imports.get_binding(&ident_id).is_some() {
                // Unannotated eager top-level reads of imported live bindings can observe
                // cross-module mutations (e.g. across sibling imports or `import()`) if deferred
                // to a later split part, so keep them in initialization.
                false
            } else if let Some(&u) = binding_to_unit.get(&ident_id) {
                // Earlier local declarations and hoisted `function` declarations are initialized
                // (no TDZ). Record as an eager top-level read so Pass 4 demotes this unit to
                // `initialization` if `u` is mutated.
                if u < current_unit || is_hoisted_fn.get(u as usize).copied().unwrap_or(false) {
                    eager_local_reads.push(u);
                    true
                } else {
                    false
                }
            } else {
                false
            }
        }
        Expr::Array(a) => a.elems.iter().flatten().all(|e| {
            e.spread.is_none()
                && is_pure_expr(
                    &e.expr,
                    comments,
                    eval_context,
                    binding_to_unit,
                    is_hoisted_fn,
                    current_unit,
                    unresolved_ctxt,
                    pure_calls,
                    eager_local_reads,
                    eager_import_read,
                    next_depth,
                )
        }),
        Expr::Object(o) => o.props.iter().all(|p| {
            let PropOrSpread::Prop(prop) = p else {
                return false;
            };
            match &**prop {
                Prop::KeyValue(kv) => {
                    !matches!(kv.key, PropName::Computed(_))
                        && is_pure_expr(
                            &kv.value,
                            comments,
                            eval_context,
                            binding_to_unit,
                            is_hoisted_fn,
                            current_unit,
                            unresolved_ctxt,
                            pure_calls,
                            eager_local_reads,
                            eager_import_read,
                            next_depth,
                        )
                }
                Prop::Shorthand(ident) => {
                    let ident_id = ident.to_id();
                    if eval_context.imports.get_binding(&ident_id).is_some() {
                        false
                    } else if let Some(&u) = binding_to_unit.get(&ident_id)
                        && (u < current_unit
                            || is_hoisted_fn.get(u as usize).copied().unwrap_or(false))
                    {
                        eager_local_reads.push(u);
                        true
                    } else {
                        false
                    }
                }
                Prop::Method(m) => !matches!(m.key, PropName::Computed(_)),
                _ => false,
            }
        }),
        Expr::Tpl(tpl) => tpl
            .exprs
            .iter()
            .all(|e| matches!(e.unwrap_parens(), Expr::Lit(_))),
        Expr::Unary(u) => match u.op {
            UnaryOp::TypeOf | UnaryOp::Bang | UnaryOp::Void => is_pure_expr(
                &u.arg,
                comments,
                eval_context,
                binding_to_unit,
                is_hoisted_fn,
                current_unit,
                unresolved_ctxt,
                pure_calls,
                eager_local_reads,
                eager_import_read,
                next_depth,
            ),
            // `+1n` throws `TypeError: Cannot convert a BigInt value to a number`.
            UnaryOp::Plus => {
                matches!(u.arg.unwrap_parens(), Expr::Lit(lit) if !matches!(lit, Lit::BigInt(_)))
            }
            UnaryOp::Minus | UnaryOp::Tilde => {
                matches!(u.arg.unwrap_parens(), Expr::Lit(_))
            }
            _ => false,
        },
        Expr::Call(call) if has_pure_annotation(call.span, comments) => {
            let Callee::Expr(callee) = &call.callee else {
                return false;
            };
            if !is_pure_callee(
                callee,
                eval_context,
                binding_to_unit,
                is_hoisted_fn,
                current_unit,
                unresolved_ctxt,
                pure_calls,
                eager_import_read,
            ) {
                return false;
            }
            call.args.iter().all(|arg| {
                arg.spread.is_none()
                    && is_pure_expr(
                        &arg.expr,
                        comments,
                        eval_context,
                        binding_to_unit,
                        is_hoisted_fn,
                        current_unit,
                        unresolved_ctxt,
                        pure_calls,
                        eager_local_reads,
                        eager_import_read,
                        next_depth,
                    )
            })
        }
        Expr::New(new) if has_pure_annotation(new.span, comments) => {
            if !is_pure_callee(
                &new.callee,
                eval_context,
                binding_to_unit,
                is_hoisted_fn,
                current_unit,
                unresolved_ctxt,
                pure_calls,
                eager_import_read,
            ) {
                return false;
            }
            new.args.as_ref().is_none_or(|args| {
                args.iter().all(|arg| {
                    arg.spread.is_none()
                        && is_pure_expr(
                            &arg.expr,
                            comments,
                            eval_context,
                            binding_to_unit,
                            is_hoisted_fn,
                            current_unit,
                            unresolved_ctxt,
                            pure_calls,
                            eager_local_reads,
                            eager_import_read,
                            next_depth,
                        )
                })
            })
        }
        _ => false,
    }
}

#[allow(clippy::too_many_arguments)]
fn is_pure_callee(
    callee: &Expr,
    eval_context: &EvalContext,
    binding_to_unit: &FxHashMap<Id, u32>,
    is_hoisted_fn: &[bool],
    current_unit: u32,
    unresolved_ctxt: SyntaxContext,
    pure_calls: &mut FxIndexMap<u32, Vec<u32>>,
    eager_import_read: &mut bool,
) -> bool {
    match callee.unwrap_parens() {
        Expr::Ident(id) => {
            let ident_id = id.to_id();
            if eval_context.imports.get_binding(&ident_id).is_some() {
                *eager_import_read = true;
                true
            } else if let Some(&u) = binding_to_unit.get(&ident_id) {
                if u < current_unit || is_hoisted_fn.get(u as usize).copied().unwrap_or(false) {
                    pure_calls.entry(u).or_default().push(current_unit);
                    true
                } else {
                    false
                }
            } else if id.ctxt == unresolved_ctxt
                && matches!(
                    id.sym.as_str(),
                    "Object"
                        | "Symbol"
                        | "Array"
                        | "Math"
                        | "Number"
                        | "String"
                        | "Boolean"
                        | "BigInt"
                        | "Map"
                        | "Set"
                        | "WeakMap"
                        | "WeakSet"
                        | "RegExp"
                )
            {
                *eager_import_read = true;
                true
            } else {
                false
            }
        }
        // e.g. `/*#__PURE__*/ React.forwardRef(...)` or `/*#__PURE__*/ Object.assign(...)`
        Expr::Member(MemberExpr {
            obj,
            prop: MemberProp::Ident(_),
            ..
        }) => {
            if let Expr::Ident(id) = obj.unwrap_parens() {
                let ident_id = id.to_id();
                if eval_context.imports.get_binding(&ident_id).is_some()
                    || (id.ctxt == unresolved_ctxt
                        && matches!(
                            id.sym.as_str(),
                            "Object"
                                | "Symbol"
                                | "Array"
                                | "Math"
                                | "Number"
                                | "String"
                                | "Map"
                                | "Set"
                        ))
                {
                    *eager_import_read = true;
                    true
                } else {
                    false
                }
            } else {
                false
            }
        }
        _ => false,
    }
}

fn classify_fresh_kind(expr: &Expr, comments: &dyn Comments) -> FreshKind {
    match expr.unwrap_parens() {
        Expr::Fn(_) | Expr::Arrow(_) => FreshKind::FreshObjOrFn,
        Expr::Object(o) if is_fresh_object_for_attach(o) => FreshKind::FreshObjOrFn,
        Expr::Class(c) if is_pure_class_for_attach(&c.class) => FreshKind::FreshObjOrFn,
        Expr::Call(c) if has_pure_annotation(c.span, comments) => FreshKind::PureCall,
        Expr::New(n) if has_pure_annotation(n.span, comments) => FreshKind::PureCall,
        _ => FreshKind::None,
    }
}

fn is_primitive_literal_expr(expr: &Expr) -> bool {
    match expr.unwrap_parens() {
        Expr::Lit(lit) => !matches!(lit, Lit::Regex(_)),
        Expr::Tpl(tpl) => tpl
            .exprs
            .iter()
            .all(|e| matches!(e.unwrap_parens(), Expr::Lit(_))),
        Expr::Unary(u) => {
            matches!(
                u.op,
                UnaryOp::Bang | UnaryOp::Void | UnaryOp::Plus | UnaryOp::Minus | UnaryOp::Tilde
            ) && is_primitive_literal_expr(&u.arg)
        }
        _ => false,
    }
}

fn is_forbidden_attach_prop(prop: &str) -> bool {
    matches!(
        prop,
        "__proto__" | "prototype" | "length" | "name" | "caller" | "arguments" | "constructor"
    )
}

/// Visits a single declaration unit's AST to collect reads, writes, and unresolved/imported reads.
struct UnitRefVisitor<'a> {
    unit_idx: u32,
    unresolved_ctxt: SyntaxContext,
    eval_context: &'a EvalContext,
    binding_to_unit: &'a FxHashMap<Id, u32>,
    reads: FxHashSet<u32>,
    writes: FxHashSet<u32>,
    self_mutated: bool,
    reads_unresolved: bool,
    reads_import: bool,
    bailout: bool,
    in_write: bool,
    nested_depth: u32,
}

impl UnitRefVisitor<'_> {
    fn record_ident(&mut self, ident: &Ident, is_write: bool) {
        let id = ident.to_id();
        if ident.ctxt == self.unresolved_ctxt {
            if ident.sym == "eval" {
                self.bailout = true;
            }
            self.reads_unresolved = true;
            return;
        }
        if self.eval_context.imports.get_binding(&id).is_some() {
            self.reads_import = true;
            return;
        }
        if let Some(&target) = self.binding_to_unit.get(&id) {
            if target == self.unit_idx {
                if is_write && self.nested_depth > 0 {
                    self.self_mutated = true;
                }
            } else if is_write {
                self.writes.insert(target);
            } else {
                self.reads.insert(target);
            }
        }
    }
    fn record_assign_expr(&mut self, expr: &Expr) {
        match expr.unwrap_parens() {
            Expr::Ident(id) => self.record_ident(id, self.in_write),
            Expr::Member(m) => {
                // `obj.prop = val` reads `obj`, doesn't reassign the binding `obj`.
                let old = self.in_write;
                self.in_write = false;
                m.visit_with(self);
                self.in_write = old;
            }
            other => {
                let old = self.in_write;
                self.in_write = false;
                other.visit_with(self);
                self.in_write = old;
            }
        }
    }
}

impl Visit for UnitRefVisitor<'_> {
    noop_visit_type!();

    fn visit_with_stmt(&mut self, _: &WithStmt) {
        self.bailout = true;
    }

    fn visit_function(&mut self, n: &Function) {
        self.nested_depth += 1;
        n.visit_children_with(self);
        self.nested_depth -= 1;
    }

    fn visit_arrow_expr(&mut self, n: &ArrowExpr) {
        self.nested_depth += 1;
        n.visit_children_with(self);
        self.nested_depth -= 1;
    }

    fn visit_constructor(&mut self, n: &Constructor) {
        self.nested_depth += 1;
        n.visit_children_with(self);
        self.nested_depth -= 1;
    }

    fn visit_getter_prop(&mut self, n: &GetterProp) {
        self.nested_depth += 1;
        n.visit_children_with(self);
        self.nested_depth -= 1;
    }

    fn visit_setter_prop(&mut self, n: &SetterProp) {
        self.nested_depth += 1;
        n.visit_children_with(self);
        self.nested_depth -= 1;
    }

    fn visit_class_prop(&mut self, n: &ClassProp) {
        n.key.visit_with(self);
        n.decorators.visit_with(self);
        if !n.is_static {
            // Instance field initializers execute lazily on `new C()`, like methods.
            self.nested_depth += 1;
            n.value.visit_with(self);
            self.nested_depth -= 1;
        } else {
            n.value.visit_with(self);
        }
    }

    fn visit_private_prop(&mut self, n: &PrivateProp) {
        n.decorators.visit_with(self);
        if !n.is_static {
            self.nested_depth += 1;
            n.value.visit_with(self);
            self.nested_depth -= 1;
        } else {
            n.value.visit_with(self);
        }
    }

    fn visit_assign_expr(&mut self, n: &AssignExpr) {
        let old = self.in_write;
        self.in_write = true;
        n.left.visit_with(self);
        self.in_write = old;
        // Compound assignment (`+=`, etc.) also reads the target.
        if n.op != AssignOp::Assign {
            let old = self.in_write;
            self.in_write = false;
            n.left.visit_with(self);
            self.in_write = old;
        }
        let old = self.in_write;
        self.in_write = false;
        n.right.visit_with(self);
        self.in_write = old;
    }

    fn visit_update_expr(&mut self, n: &UpdateExpr) {
        if let Expr::Ident(id) = n.arg.unwrap_parens() {
            self.record_ident(id, true);
            self.record_ident(id, false);
        } else {
            n.visit_children_with(self);
        }
    }

    fn visit_for_in_stmt(&mut self, n: &ForInStmt) {
        if let ForHead::Pat(pat) = &n.left {
            let old = self.in_write;
            self.in_write = true;
            pat.visit_with(self);
            self.in_write = old;
        } else {
            n.left.visit_with(self);
        }
        n.right.visit_with(self);
        n.body.visit_with(self);
    }

    fn visit_for_of_stmt(&mut self, n: &ForOfStmt) {
        if let ForHead::Pat(pat) = &n.left {
            let old = self.in_write;
            self.in_write = true;
            pat.visit_with(self);
            self.in_write = old;
        } else {
            n.left.visit_with(self);
        }
        n.right.visit_with(self);
        n.body.visit_with(self);
    }

    fn visit_simple_assign_target(&mut self, n: &SimpleAssignTarget) {
        match n {
            SimpleAssignTarget::Ident(bi) => {
                self.record_ident(&bi.id, self.in_write);
            }
            SimpleAssignTarget::Member(m) => {
                // `obj.prop = val` reads `obj`, doesn't reassign the binding `obj`.
                let old = self.in_write;
                self.in_write = false;
                m.visit_with(self);
                self.in_write = old;
            }
            SimpleAssignTarget::Paren(p) => {
                self.record_assign_expr(&p.expr);
            }
            _ => n.visit_children_with(self),
        }
    }

    fn visit_pat(&mut self, pat: &Pat) {
        if let Pat::Ident(bi) = pat {
            if self.in_write {
                self.record_ident(&bi.id, true);
            }
        } else if let Pat::Expr(expr) = pat {
            self.record_assign_expr(expr);
        } else if let Pat::Assign(a) = pat {
            a.left.visit_with(self);
            let old = self.in_write;
            self.in_write = false;
            a.right.visit_with(self);
            self.in_write = old;
        } else {
            pat.visit_children_with(self);
        }
    }

    fn visit_assign_pat_prop(&mut self, n: &AssignPatProp) {
        if self.in_write {
            self.record_ident(&n.key, true);
        }
        let old = self.in_write;
        self.in_write = false;
        n.value.visit_with(self);
        self.in_write = old;
    }

    fn visit_key_value_pat_prop(&mut self, n: &KeyValuePatProp) {
        let old = self.in_write;
        self.in_write = false;
        n.key.visit_with(self);
        self.in_write = old;
        n.value.visit_with(self);
    }

    fn visit_member_expr(&mut self, n: &MemberExpr) {
        n.obj.visit_with(self);
        if let MemberProp::Computed(c) = &n.prop {
            c.expr.visit_with(self);
        }
    }

    fn visit_prop(&mut self, n: &Prop) {
        match n {
            Prop::Shorthand(id) => self.record_ident(id, false),
            _ => n.visit_children_with(self),
        }
    }

    fn visit_prop_name(&mut self, n: &PropName) {
        if let PropName::Computed(c) = n {
            c.expr.visit_with(self);
        }
    }

    fn visit_expr(&mut self, e: &Expr) {
        if let Expr::Ident(id) = e {
            self.record_ident(id, false);
        } else {
            let old = self.in_write;
            self.in_write = false;
            e.visit_children_with(self);
            self.in_write = old;
        }
    }
}

/// Collect hoisted `var` declarations inside a top-level statement (like `if (...) { var x = 1;
/// }`). In strict-mode ES modules, block-nested `function` declarations are block-scoped (not
/// hoisted to module scope), and `var`s inside functions/getters/setters/classes/static blocks are
/// scoped to those bodies.
struct NestedVarCollector {
    ids: Vec<(Id, Span)>,
}

impl Visit for NestedVarCollector {
    noop_visit_type!();
    fn visit_function(&mut self, _: &Function) {}
    fn visit_arrow_expr(&mut self, _: &ArrowExpr) {}
    fn visit_class(&mut self, _: &Class) {}
    fn visit_getter_prop(&mut self, _: &GetterProp) {}
    fn visit_setter_prop(&mut self, _: &SetterProp) {}
    fn visit_method_prop(&mut self, _: &MethodProp) {}
    fn visit_constructor(&mut self, _: &Constructor) {}
    fn visit_class_method(&mut self, _: &ClassMethod) {}
    fn visit_private_method(&mut self, _: &PrivateMethod) {}
    fn visit_static_block(&mut self, _: &StaticBlock) {}
    fn visit_var_decl(&mut self, n: &VarDecl) {
        if n.kind == VarDeclKind::Var {
            for d in &n.decls {
                for id in find_pat_ids::<_, Id>(&d.name) {
                    self.ids.push((id, d.span()));
                }
            }
        }
    }
}

fn has_no_split_comment(span: Span, comments: &dyn Comments) -> bool {
    let check = |c: &swc_core::common::comments::Comment| c.text.contains("turbopack: no-split");
    comments
        .get_leading(span.lo)
        .is_some_and(|cs| cs.iter().any(check))
        || comments
            .get_trailing(span.hi)
            .is_some_and(|cs| cs.iter().any(check))
}

fn is_splittable_directive(value: &str) -> bool {
    matches!(
        value,
        "use strict"
            | "use turbopack: no side effects"
            | "use turbopack no side effects"
            | "use turbopack: constants"
    )
}

/// Build the declaration layout for `module`. Returns `None` if the module cannot be safely split.
pub(crate) fn build_declaration_layout(
    module: &Module,
    comments: &dyn Comments,
    eval_context: &EvalContext,
    locals_only: bool,
) -> Option<ModuleDeclarationLayout> {
    // Reject modules explicitly marked `/* turbopack: no-split */` or containing non-standard
    // directives (including `"use turbopack: no split"` and framework directives).
    if has_no_split_comment(module.span, comments) {
        return None;
    }
    for item in &module.body {
        if has_no_split_comment(item.span(), comments) {
            return None;
        }
    }
    for item in module.body.iter().take_while(|item| is_directive(item)) {
        if let ModuleItem::Stmt(Stmt::Expr(ExprStmt { expr, .. })) = item
            && let Expr::Lit(Lit::Str(s)) = &**expr
            && !s.value.as_str().is_some_and(is_splittable_directive)
        {
            return None;
        }
    }

    let unresolved_ctxt = SyntaxContext::empty().apply_mark(eval_context.unresolved_mark);

    let mut units: Vec<DeclUnit> = Vec::new();
    let mut binding_to_unit: FxHashMap<Id, u32> = FxHashMap::default();
    let mut location_to_unit: FxHashMap<DeclLocation, u32> = FxHashMap::default();
    let mut initialization: Vec<u32> = Vec::new();
    let mut in_init: Vec<bool> = Vec::new();
    let mut pure_calls: FxIndexMap<u32, Vec<u32>> = FxIndexMap::default();
    let mut attached_pairs: Vec<(u32, u32)> = Vec::new();

    // Skip leading directives.
    let first_non_directive = module
        .body
        .iter()
        .position(|item| !is_directive(item))
        .unwrap_or(module.body.len());

    // First pass: register hoisted `function` declarations so mutual recursion and earlier pure
    // references to hoisted functions know their unit index.
    // Wait: we assign unit indices in source order, so we pre-collect hoisted `FnDecl` ids only
    // after numbering all units! Even simpler: number units in source order in Pass 1, then run
    // purity & dependency analysis in Pass 2!
    enum UnitAst<'a> {
        Fn(&'a FnDecl),
        Class(&'a ClassDecl),
        DefaultFn(&'a FnExpr),
        DefaultClass(&'a ClassExpr),
        DefaultExpr(&'a Expr),
        VarDeclarator { decl: &'a VarDeclarator },
        Stmt(&'a Stmt),
    }

    let mut unit_asts: Vec<UnitAst<'_>> = Vec::new();

    for (body_idx, item) in module.body.iter().enumerate().skip(first_non_directive) {
        let body_idx = body_idx as u32;
        match item {
            ModuleItem::ModuleDecl(decl) => match decl {
                ModuleDecl::Import(_) => {}
                ModuleDecl::ExportNamed(ne) => {
                    if ne.src.is_some() && !locals_only {
                        // External re-exports should have been split by `follow_reexports`.
                        return None;
                    }
                }
                ModuleDecl::ExportAll(_) => {
                    if !locals_only {
                        return None;
                    }
                }
                ModuleDecl::ExportDecl(ed) => match &ed.decl {
                    Decl::Fn(f) => {
                        let u = units.len() as u32;
                        let id = f.ident.to_id();
                        let loc = DeclLocation::BodyItem(body_idx);
                        binding_to_unit.insert(id.clone(), u);
                        location_to_unit.insert(loc, u);
                        units.push(DeclUnit {
                            location: loc,
                            bindings: vec![(id, f.ident.span)],
                            is_mutated: false,
                            reads_unresolved: false,
                            reads_import: false,
                            is_primitive_const: false,
                            fresh_kind: FreshKind::FreshObjOrFn,
                        });
                        in_init.push(false);
                        unit_asts.push(UnitAst::Fn(f));
                    }
                    Decl::Class(c) => {
                        let u = units.len() as u32;
                        let id = c.ident.to_id();
                        let loc = DeclLocation::BodyItem(body_idx);
                        let pure = is_pure_class(&c.class);
                        binding_to_unit.insert(id.clone(), u);
                        location_to_unit.insert(loc, u);
                        units.push(DeclUnit {
                            location: loc,
                            bindings: vec![(id, c.ident.span)],
                            is_mutated: false,
                            reads_unresolved: false,
                            reads_import: false,
                            is_primitive_const: false,
                            fresh_kind: if is_pure_class_for_attach(&c.class) {
                                FreshKind::FreshObjOrFn
                            } else {
                                FreshKind::None
                            },
                        });
                        in_init.push(!pure);
                        if !pure {
                            initialization.push(u);
                        }
                        unit_asts.push(UnitAst::Class(c));
                    }
                    Decl::Var(v) => {
                        for (j, d) in v.decls.iter().enumerate() {
                            let u = units.len() as u32;
                            let loc = DeclLocation::VarDeclarator {
                                body_idx,
                                decl_idx: j as u32,
                            };
                            let ids: Vec<(Id, Span)> = find_pat_ids::<_, Id>(&d.name)
                                .into_iter()
                                .map(|id| (id, d.span()))
                                .collect();
                            for (id, _) in &ids {
                                if binding_to_unit.insert(id.clone(), u).is_some() {
                                    // Duplicate top-level var declaration — bail out safely.
                                    return None;
                                }
                            }
                            location_to_unit.insert(loc, u);
                            units.push(DeclUnit {
                                location: loc,
                                bindings: ids,
                                is_mutated: false,
                                reads_unresolved: false,
                                reads_import: false,
                                is_primitive_const: false,
                                fresh_kind: FreshKind::None,
                            });
                            in_init.push(false);
                            unit_asts.push(UnitAst::VarDeclarator { decl: d });
                        }
                    }
                    Decl::Using(_) => return None,
                    Decl::TsInterface(_)
                    | Decl::TsTypeAlias(_)
                    | Decl::TsEnum(_)
                    | Decl::TsModule(_) => {}
                },
                ModuleDecl::ExportDefaultDecl(edd) => {
                    let u = units.len() as u32;
                    let loc = DeclLocation::BodyItem(body_idx);
                    location_to_unit.insert(loc, u);
                    match &edd.decl {
                        DefaultDecl::Fn(f) => {
                            let (id, span) = match &f.ident {
                                Some(ident) => (ident.to_id(), ident.span),
                                None => (
                                    (
                                        MAGIC_IDENTIFIER_DEFAULT_EXPORT_ATOM.clone(),
                                        SyntaxContext::empty(),
                                    ),
                                    edd.span,
                                ),
                            };
                            binding_to_unit.insert(id.clone(), u);
                            units.push(DeclUnit {
                                location: loc,
                                bindings: vec![(id, span)],
                                is_mutated: false,
                                reads_unresolved: false,
                                reads_import: false,
                                is_primitive_const: false,
                                fresh_kind: FreshKind::FreshObjOrFn,
                            });
                            in_init.push(false);
                            unit_asts.push(UnitAst::DefaultFn(f));
                        }
                        DefaultDecl::Class(c) => {
                            let (id, span) = match &c.ident {
                                Some(ident) => (ident.to_id(), ident.span),
                                None => (
                                    (
                                        MAGIC_IDENTIFIER_DEFAULT_EXPORT_ATOM.clone(),
                                        SyntaxContext::empty(),
                                    ),
                                    edd.span,
                                ),
                            };
                            let pure = is_pure_class(&c.class);
                            binding_to_unit.insert(id.clone(), u);
                            units.push(DeclUnit {
                                location: loc,
                                bindings: vec![(id, span)],
                                is_mutated: false,
                                reads_unresolved: false,
                                reads_import: false,
                                is_primitive_const: false,
                                fresh_kind: if is_pure_class_for_attach(&c.class) {
                                    FreshKind::FreshObjOrFn
                                } else {
                                    FreshKind::None
                                },
                            });
                            in_init.push(!pure);
                            if !pure {
                                initialization.push(u);
                            }
                            unit_asts.push(UnitAst::DefaultClass(c));
                        }
                        DefaultDecl::TsInterfaceDecl(_) => return None,
                    }
                }
                ModuleDecl::ExportDefaultExpr(ede) => {
                    let u = units.len() as u32;
                    let loc = DeclLocation::BodyItem(body_idx);
                    let id = (
                        MAGIC_IDENTIFIER_DEFAULT_EXPORT_ATOM.clone(),
                        SyntaxContext::empty(),
                    );
                    binding_to_unit.insert(id.clone(), u);
                    location_to_unit.insert(loc, u);
                    units.push(DeclUnit {
                        location: loc,
                        bindings: vec![(id, ede.span)],
                        is_mutated: false,
                        reads_unresolved: false,
                        reads_import: false,
                        is_primitive_const: false,
                        fresh_kind: FreshKind::None,
                    });
                    in_init.push(false);
                    unit_asts.push(UnitAst::DefaultExpr(&ede.expr));
                }
                _ => return None,
            },
            ModuleItem::Stmt(stmt) => match stmt {
                Stmt::Empty(_) => {}
                Stmt::Decl(Decl::Fn(f)) => {
                    let u = units.len() as u32;
                    let id = f.ident.to_id();
                    let loc = DeclLocation::BodyItem(body_idx);
                    if binding_to_unit.insert(id.clone(), u).is_some() {
                        return None;
                    }
                    location_to_unit.insert(loc, u);
                    units.push(DeclUnit {
                        location: loc,
                        bindings: vec![(id, f.ident.span)],
                        is_mutated: false,
                        reads_unresolved: false,
                        reads_import: false,
                        is_primitive_const: false,
                        fresh_kind: FreshKind::FreshObjOrFn,
                    });
                    in_init.push(false);
                    unit_asts.push(UnitAst::Fn(f));
                }
                Stmt::Decl(Decl::Class(c)) => {
                    let u = units.len() as u32;
                    let id = c.ident.to_id();
                    let loc = DeclLocation::BodyItem(body_idx);
                    let pure = is_pure_class(&c.class);
                    if binding_to_unit.insert(id.clone(), u).is_some() {
                        return None;
                    }
                    location_to_unit.insert(loc, u);
                    units.push(DeclUnit {
                        location: loc,
                        bindings: vec![(id, c.ident.span)],
                        is_mutated: false,
                        reads_unresolved: false,
                        reads_import: false,
                        is_primitive_const: false,
                        fresh_kind: if is_pure_class_for_attach(&c.class) {
                            FreshKind::FreshObjOrFn
                        } else {
                            FreshKind::None
                        },
                    });
                    in_init.push(!pure);
                    if !pure {
                        initialization.push(u);
                    }
                    unit_asts.push(UnitAst::Class(c));
                }
                Stmt::Decl(Decl::Var(v)) => {
                    for (j, d) in v.decls.iter().enumerate() {
                        let u = units.len() as u32;
                        let loc = DeclLocation::VarDeclarator {
                            body_idx,
                            decl_idx: j as u32,
                        };
                        let ids: Vec<(Id, Span)> = find_pat_ids::<_, Id>(&d.name)
                            .into_iter()
                            .map(|id| (id, d.span()))
                            .collect();
                        for (id, _) in &ids {
                            if binding_to_unit.insert(id.clone(), u).is_some() {
                                return None;
                            }
                        }
                        location_to_unit.insert(loc, u);
                        units.push(DeclUnit {
                            location: loc,
                            bindings: ids,
                            is_mutated: false,
                            reads_unresolved: false,
                            reads_import: false,
                            is_primitive_const: false,
                            fresh_kind: FreshKind::None,
                        });
                        in_init.push(false);
                        unit_asts.push(UnitAst::VarDeclarator { decl: d });
                    }
                }
                Stmt::Decl(Decl::Using(_)) => return None,
                Stmt::Decl(_) => {}
                Stmt::With(_) => return None,
                other_stmt => {
                    let u = units.len() as u32;
                    let loc = DeclLocation::BodyItem(body_idx);
                    let mut nested = NestedVarCollector { ids: Vec::new() };
                    other_stmt.visit_with(&mut nested);
                    for (id, _) in &nested.ids {
                        if binding_to_unit.insert(id.clone(), u).is_some() {
                            return None;
                        }
                    }
                    location_to_unit.insert(loc, u);
                    units.push(DeclUnit {
                        location: loc,
                        bindings: nested.ids,
                        is_mutated: false,
                        reads_unresolved: false,
                        reads_import: false,
                        is_primitive_const: false,
                        fresh_kind: FreshKind::None,
                    });
                    // Purity / attached-assignment check happens in Pass 2 below.
                    in_init.push(false);
                    unit_asts.push(UnitAst::Stmt(other_stmt));
                }
            },
        }
    }

    if units.is_empty() {
        return None;
    }

    let is_hoisted_fn: Vec<bool> = unit_asts
        .iter()
        .map(|ast| matches!(ast, UnitAst::Fn(_) | UnitAst::DefaultFn(_)))
        .collect();

    // Pass 2: Classify purity of VarDeclarators, DefaultExprs, and Stmts (including attached
    // `Comp.displayName = "..."` property assignments).
    let mut eager_local_reads: Vec<Vec<u32>> = vec![Vec::new(); units.len()];
    let mut eager_import_reads: Vec<bool> = vec![false; units.len()];
    for (u_idx, ast) in unit_asts.iter().enumerate() {
        let u = u_idx as u32;
        match ast {
            UnitAst::VarDeclarator { decl } => {
                let simple_ident = matches!(decl.name, Pat::Ident(_));
                let pure = simple_ident
                    && decl.init.as_deref().is_none_or(|init| {
                        is_pure_expr(
                            init,
                            comments,
                            eval_context,
                            &binding_to_unit,
                            &is_hoisted_fn,
                            u,
                            unresolved_ctxt,
                            &mut pure_calls,
                            &mut eager_local_reads[u_idx],
                            &mut eager_import_reads[u_idx],
                            16,
                        )
                    });
                if pure {
                    if let Some(init) = decl.init.as_deref() {
                        units[u_idx].fresh_kind = classify_fresh_kind(init, comments);
                        units[u_idx].is_primitive_const = is_primitive_literal_expr(init);
                    } else {
                        units[u_idx].is_primitive_const = true;
                    }
                } else {
                    eager_local_reads[u_idx].clear();
                    eager_import_reads[u_idx] = false;
                    in_init[u_idx] = true;
                    initialization.push(u);
                }
            }
            UnitAst::DefaultExpr(expr) => {
                let pure = is_pure_expr(
                    expr,
                    comments,
                    eval_context,
                    &binding_to_unit,
                    &is_hoisted_fn,
                    u,
                    unresolved_ctxt,
                    &mut pure_calls,
                    &mut eager_local_reads[u_idx],
                    &mut eager_import_reads[u_idx],
                    16,
                );
                if pure {
                    units[u_idx].fresh_kind = classify_fresh_kind(expr, comments);
                    units[u_idx].is_primitive_const = is_primitive_literal_expr(expr);
                } else {
                    eager_local_reads[u_idx].clear();
                    eager_import_reads[u_idx] = false;
                    in_init[u_idx] = true;
                    initialization.push(u);
                }
            }
            UnitAst::Stmt(stmt) => {
                // Check for attached property assignment on a fresh pure local declaration:
                // e.g. `Button.displayName = "Button"`.
                let mut attached = false;
                if let Stmt::Expr(ExprStmt { expr, .. }) = stmt
                    && let Expr::Assign(AssignExpr {
                        op: AssignOp::Assign,
                        left:
                            AssignTarget::Simple(SimpleAssignTarget::Member(MemberExpr {
                                obj,
                                prop: MemberProp::Ident(prop),
                                ..
                            })),
                        right,
                        ..
                    }) = expr.unwrap_parens()
                    && let Expr::Ident(target_ident) = obj.unwrap_parens()
                    && let Some(&target_u) = binding_to_unit.get(&target_ident.to_id())
                    && target_u < u
                    && !in_init[target_u as usize]
                {
                    let target_fresh = units[target_u as usize].fresh_kind;
                    let allow_prop = match target_fresh {
                        FreshKind::FreshObjOrFn => !is_forbidden_attach_prop(prop.sym.as_str()),
                        FreshKind::PureCall => matches!(
                            prop.sym.as_str(),
                            "displayName"
                                | "defaultProps"
                                | "propTypes"
                                | "contextTypes"
                                | "childContextTypes"
                        ),
                        FreshKind::None => false,
                    };
                    if allow_prop
                        && is_pure_expr(
                            right,
                            comments,
                            eval_context,
                            &binding_to_unit,
                            &is_hoisted_fn,
                            u,
                            unresolved_ctxt,
                            &mut pure_calls,
                            &mut eager_local_reads[u_idx],
                            &mut eager_import_reads[u_idx],
                            16,
                        )
                    {
                        attached = true;
                        attached_pairs.push((u, target_u));
                    } else {
                        eager_local_reads[u_idx].clear();
                        eager_import_reads[u_idx] = false;
                    }
                }
                if !attached {
                    in_init[u_idx] = true;
                    initialization.push(u);
                }
            }
            _ => {}
        }
    }

    // Pass 3: Visit every unit's AST to collect reads, writes (bidirectional!), and
    // unresolved/imported reads.
    let mut dependencies: Vec<Vec<u32>> = vec![Vec::new(); units.len()];
    let mut attached_write_max: Vec<Option<u32>> = vec![None; units.len()];
    let mut attached_writes_by_target: Vec<Vec<u32>> = vec![Vec::new(); units.len()];
    for (u, target_u) in attached_pairs {
        dependencies[u as usize].push(target_u);
        dependencies[target_u as usize].push(u);
        let slot = &mut attached_write_max[target_u as usize];
        *slot = Some(slot.map_or(u, |prev| prev.max(u)));
        attached_writes_by_target[target_u as usize].push(u);
    }

    for (u_idx, ast) in unit_asts.iter().enumerate() {
        let mut visitor = UnitRefVisitor {
            unit_idx: u_idx as u32,
            unresolved_ctxt,
            eval_context,
            binding_to_unit: &binding_to_unit,
            reads: FxHashSet::default(),
            writes: FxHashSet::default(),
            self_mutated: false,
            reads_unresolved: false,
            reads_import: false,
            bailout: false,
            in_write: false,
            nested_depth: 0,
        };
        match ast {
            UnitAst::Fn(f) => f.function.visit_with(&mut visitor),
            UnitAst::Class(c) => c.class.visit_with(&mut visitor),
            UnitAst::DefaultFn(f) => f.function.visit_with(&mut visitor),
            UnitAst::DefaultClass(c) => c.class.visit_with(&mut visitor),
            UnitAst::DefaultExpr(e) => e.visit_with(&mut visitor),
            UnitAst::VarDeclarator { decl, .. } => {
                // Visit initializer (and default values in pattern, not the bound name itself).
                decl.init.visit_with(&mut visitor);
                if !matches!(decl.name, Pat::Ident(_)) {
                    decl.name.visit_with(&mut visitor);
                }
            }
            UnitAst::Stmt(s) => s.visit_with(&mut visitor),
        }
        if visitor.bailout {
            return None;
        }
        units[u_idx].reads_unresolved = visitor.reads_unresolved;
        units[u_idx].reads_import = visitor.reads_import;
        if visitor.self_mutated {
            units[u_idx].is_mutated = true;
        }
        for target in visitor.reads {
            dependencies[u_idx].push(target);
        }
        for target in visitor.writes {
            units[target as usize].is_mutated = true;
            // Bidirectional edge keeps a mutable binding and all its writers in the same part.
            dependencies[u_idx].push(target);
            dependencies[target as usize].push(u_idx as u32);
        }
    }

    // Pass 4 (deterministic fixpoint): Promote any pure top-level initializer that could observe
    // different state if reordered after `initialization` (or after an attached property write):
    //   - eagerly reading a mutated local binding (`let x = 1; export const snap = x; x = 2;`)
    //   - eagerly reading a local object/fn before an attached property write (`obj.k = 2`) or
    //     before a later `init` statement that could mutate its properties (`mutate(obj)`)
    //   - eagerly reading an imported binding / calling an imported/global `/*#__PURE__*/` callee
    //     before a later `init` statement (`export const snap = /*#__PURE__*/ getMode();
    //     setMode()`)
    //   - calling a local `/*#__PURE__*/ localFn(...)` whose transitive closure reads an unresolved
    //     global, a mutated local, an `in_init` unit, or (when before a later `init`) an imported
    //     binding.
    let mut promoted_any = true;
    while promoted_any {
        promoted_any = false;

        // Propagate attached writes reachable from `initialization` into `initialization` so
        // `last_init_unit` accurately bounds their source position (e.g.
        // `const alias = obj; const snap = readK(alias); obj.k = 2;`).
        if !initialization.is_empty() {
            let mut visited = FxHashSet::default();
            let mut stack: Vec<u32> = initialization.clone();
            while let Some(d) = stack.pop() {
                if !visited.insert(d) {
                    continue;
                }
                for &w in &attached_writes_by_target[d as usize] {
                    if !in_init[w as usize] {
                        in_init[w as usize] = true;
                        initialization.push(w);
                        promoted_any = true;
                    }
                }
                for &dep in &dependencies[d as usize] {
                    stack.push(dep);
                }
            }
        }

        let last_init_unit = initialization.iter().copied().max();

        for (u_idx, reads) in eager_local_reads.iter().enumerate() {
            if in_init[u_idx] {
                continue;
            }
            let u = u_idx as u32;
            let before_later_init = last_init_unit.is_some_and(|last| u < last);
            let mut must_promote = (before_later_init && eager_import_reads[u_idx])
                || reads.iter().any(|&dep| {
                    let dep_unit = &units[dep as usize];
                    dep_unit.is_mutated
                        || attached_write_max[dep as usize].is_some_and(|w| w > u)
                        || (before_later_init && !dep_unit.is_primitive_const)
                });
            if !must_promote && !reads.is_empty() {
                // Also walk transitive `dependencies` of eager local reads so closures/aliases
                // referencing an object with a later attached write (`obj.k = 2`) are promoted
                // even when `initialization` is otherwise empty.
                let mut visited = FxHashSet::default();
                let mut stack: Vec<u32> = reads.clone();
                while let Some(d) = stack.pop() {
                    if !visited.insert(d) {
                        continue;
                    }
                    if attached_write_max[d as usize].is_some_and(|w| w > u) {
                        must_promote = true;
                        break;
                    }
                    for &dep in &dependencies[d as usize] {
                        stack.push(dep);
                    }
                }
            }
            if must_promote {
                in_init[u_idx] = true;
                initialization.push(u);
                promoted_any = true;
            }
        }

        if !pure_calls.is_empty() {
            let last_init_unit = initialization.iter().copied().max();
            for (&callee, callers) in &pure_calls {
                let mut visited = FxHashSet::default();
                let mut stack = vec![callee];
                let mut always_impure = false;
                let mut reads_import_or_non_primitive = false;
                let mut max_attached_write: Option<u32> = None;
                let mut max_non_hoisted_dep: Option<u32> = None;
                while let Some(d) = stack.pop() {
                    if !visited.insert(d) {
                        continue;
                    }
                    let unit = &units[d as usize];
                    if unit.reads_unresolved || unit.is_mutated || in_init[d as usize] {
                        always_impure = true;
                        break;
                    }
                    if !is_hoisted_fn[d as usize] {
                        max_non_hoisted_dep =
                            Some(max_non_hoisted_dep.map_or(d, |prev| prev.max(d)));
                    }
                    if let Some(w) = attached_write_max[d as usize] {
                        max_attached_write = Some(max_attached_write.map_or(w, |prev| prev.max(w)));
                    }
                    if unit.reads_import || !unit.is_primitive_const {
                        reads_import_or_non_primitive = true;
                    }
                    for &dep in &dependencies[d as usize] {
                        stack.push(dep);
                    }
                }
                if always_impure
                    || reads_import_or_non_primitive
                    || max_attached_write.is_some()
                    || max_non_hoisted_dep.is_some()
                {
                    for &caller in callers {
                        if !in_init[caller as usize]
                            && (always_impure
                                || max_attached_write.is_some_and(|w| w > caller)
                                || max_non_hoisted_dep.is_some_and(|d| d > caller)
                                || (reads_import_or_non_primitive
                                    && last_init_unit.is_some_and(|last| caller < last)))
                        {
                            in_init[caller as usize] = true;
                            initialization.push(caller);
                            promoted_any = true;
                        }
                    }
                }
            }
        }
    }

    // Deduplicate dependency lists & sort initialization for determinism.
    for deps in &mut dependencies {
        deps.sort_unstable();
        deps.dedup();
    }
    initialization.sort_unstable();
    initialization.dedup();

    // Pass 5: Map every local export name to its declaring unit index.
    let mut exports: Vec<(RcStr, u32)> = Vec::new();
    for (export_name, (id, _span)) in &eval_context.imports.exports_ids {
        // In `locals_only` mode, skip exports that are actually re-exports.
        if let Some(
            crate::analyzer::imports::Export::ImportedBinding(..)
            | crate::analyzer::imports::Export::ImportedNamespace(..),
        ) = eval_context.imports.exports.get(export_name)
        {
            continue;
        }
        let &unit_idx = binding_to_unit.get(id)?;
        exports.push((export_name.clone(), unit_idx));
    }
    exports.sort_by(|a, b| a.0.cmp(&b.0));

    if exports.is_empty() {
        return None;
    }

    Some(ModuleDeclarationLayout {
        units,
        location_to_unit,
        dependencies,
        initialization,
        exports,
    })
}

/// Compute the [`DeclarationGraph`] for an [`EcmascriptModuleAsset`] (or its locals view when
/// `locals_only = true`).
#[turbo_tasks::function]
pub(crate) async fn compute_ecmascript_declaration_graph(
    module: ResolvedVc<EcmascriptModuleAsset>,
    locals_only: bool,
) -> Result<Vc<OptionDeclarationGraph>> {
    let raw = module.await?;
    let options = raw.options.await?;
    if !options.module_fragments_enabled {
        return Ok(Vc::cell(None));
    }

    let analyze = module.analyze().await?;
    if analyze.has_direct_eval {
        return Ok(Vc::cell(None));
    }
    if let Some(async_mod) = *analyze.async_module.await?
        && async_mod.await?.has_top_level_await
    {
        return Ok(Vc::cell(None));
    }

    // Verify ESM exports shape.
    let EcmascriptExports::EsmExports(esm_exports) = *module.get_exports().await? else {
        return Ok(Vc::cell(None));
    };
    let esm_exports_ref = esm_exports.await?;
    if !locals_only {
        if !esm_exports_ref.star_exports.is_empty() {
            return Ok(Vc::cell(None));
        }
        if esm_exports_ref
            .exports
            .values()
            .any(|e| !matches!(e, EsmExport::LocalBinding(_, _)))
        {
            return Ok(Vc::cell(None));
        }
    }

    let parsed = module.failsafe_parse().await?;
    let ParseResult::Ok {
        program,
        comments,
        eval_context,
        globals,
        ..
    } = &*parsed
    else {
        return Ok(Vc::cell(None));
    };
    let Program::Module(ast_module) = program else {
        return Ok(Vc::cell(None));
    };

    if eval_context.imports.has_top_level_await
        || parse_module_turbopack_directives(program).no_split
    {
        return Ok(Vc::cell(None));
    }

    let Some(layout) = GLOBALS.set(globals, || {
        build_declaration_layout(ast_module, comments, eval_context, locals_only)
    }) else {
        return Ok(Vc::cell(None));
    };

    // Map outgoing `ModuleReference`s to the declaration units that use them via `CodeGens`
    // (`EsmBindings` + reference codegens) and `AstPathTrie`!
    let code_gens = analyze.code_generation.await?;
    // Bail out on any whole-module codegen without a localized AST path (such as
    // `ExportsInfoBinding`, `ModuleHotReferenceCodeGen`, `ImportMetaBinding`, or any future
    // module-wide codegen) so it cannot run redundantly or break identity across split parts.
    if code_gens
        .code_gens
        .iter()
        .any(|cg| !matches!(cg, CodeGen::EsmBindings(_)) && cg.ast_path().is_none())
    {
        return Ok(Vc::cell(None));
    }
    let mut reference_users = compute_reference_users(&code_gens, &layout);

    // Side-effect-only non-graph ESM imports (e.g. `import 'node:fs'` or `import './missing'`
    // resolving to `External` or `Unresolvable`) have no `EsmBindings` entry and produce no
    // `SingleModuleGraph` `out_edges`. Record them as `Initialization` so `split_modules`
    // preserves their code generation (`__turbopack_context__.x(...)` / `MODULE_NOT_FOUND` throw).
    let seen_refs: FxHashSet<ResolvedVc<Box<dyn ModuleReference>>> =
        reference_users.iter().map(|(r, _)| *r).collect();
    let esm_refs = if locals_only {
        analyze.esm_local_references.await?
    } else {
        analyze.esm_references.await?
    };
    for &esm_ref in esm_refs.iter() {
        let trait_ref: ResolvedVc<Box<dyn ModuleReference>> = ResolvedVc::upcast(esm_ref);
        if seen_refs.contains(&trait_ref) {
            continue;
        }
        if matches!(
            esm_ref.get_referenced_asset().await?,
            ReferencedAsset::External(..) | ReferencedAsset::Unresolvable
        ) {
            reference_users.push((trait_ref, ImportDeclUsers::Initialization));
        }
    }

    Ok(Vc::cell(Some(
        DeclarationGraph {
            decl_count: layout.units.len() as u32,
            dependencies: layout.dependencies,
            exports: layout.exports,
            initialization: layout.initialization,
            reference_users,
        }
        .resolved_cell(),
    )))
}

fn compute_reference_users(
    code_gens: &CodeGens,
    layout: &ModuleDeclarationLayout,
) -> Vec<(ResolvedVc<Box<dyn ModuleReference>>, ImportDeclUsers)> {
    let trie = &code_gens.ast_paths;
    let mut map: FxIndexMap<ResolvedVc<Box<dyn ModuleReference>>, Option<FxHashSet<u32>>> =
        FxIndexMap::default();

    let mut record = |reference: ResolvedVc<Box<dyn ModuleReference>>, path: AstPathId| {
        let unit = extract_body_and_var_decl(trie, path).and_then(|(body_idx, var_decl_idx)| {
            if let Some(decl_idx) = var_decl_idx {
                layout
                    .location_to_unit
                    .get(&DeclLocation::VarDeclarator { body_idx, decl_idx })
                    .copied()
            } else {
                layout
                    .location_to_unit
                    .get(&DeclLocation::BodyItem(body_idx))
                    .copied()
            }
        });
        let entry = map
            .entry(reference)
            .or_insert_with(|| Some(FxHashSet::default()));
        match (entry, unit) {
            (Some(set), Some(u)) => {
                set.insert(u);
            }
            (slot, None) => {
                // Reference is outside any tracked DeclUnit — conservatively treat as
                // Initialization.
                *slot = None;
            }
            (None, _) => {}
        }
    };

    for cg in &code_gens.code_gens {
        match cg {
            CodeGen::EsmBindings(bindings) => {
                for (esm_ref, path) in bindings.iter_reference_paths() {
                    record(ResolvedVc::upcast(esm_ref), path);
                }
            }
            _ => {
                cg.for_each_reference_and_ast_path(|reference, path| {
                    record(reference, path);
                });
            }
        }
    }

    map.into_iter()
        .map(|(reference, users)| {
            let users = match users {
                Some(set) if !set.is_empty() => {
                    let mut v: Vec<u32> = set.into_iter().collect();
                    v.sort_unstable();
                    ImportDeclUsers::Decls(v)
                }
                _ => ImportDeclUsers::Initialization,
            };
            (reference, users)
        })
        .collect()
}
