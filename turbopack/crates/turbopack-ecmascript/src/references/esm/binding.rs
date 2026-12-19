use anyhow::Result;
use bincode::{Decode, Encode};
use rustc_hash::FxHashMap;
use swc_core::{
    atoms::atom,
    common::{
        DUMMY_SP, Spanned, SyntaxContext,
        comments::{Comment, CommentKind, Comments},
        source_map::PURE_SP,
    },
    ecma::{
        ast::{
            ComputedPropName, Decl, Expr, Ident, KeyValueProp, Lit, MemberExpr, MemberProp, Pat,
            Prop, PropName, SimpleAssignTarget, Stmt, Str, VarDecl, VarDeclKind, VarDeclarator,
        },
        visit::{
            AstParentKind,
            fields::{
                CalleeField, ExprField, MemberExprField, ParenExprField, PropField, TaggedTplField,
                VarDeclaratorField,
            },
        },
    },
};
use turbo_rcstr::RcStr;
use turbo_tasks::{FxIndexMap, NonLocalValue, ResolvedVc, Vc};
use turbopack_core::chunk::ChunkingContext;

use crate::{
    EcmascriptChunkPlaceable, ScopeHoistingContext,
    analyzer::graph::{
        NamespaceAccess,
        namespace_access::{enclosing_position, is_this_receiver_position},
    },
    ast_path_trie::{AstPathId, AstPathTrie},
    code_gen::{CodeGeneration, CodeGenerationHoistedStmt, HoistedStmtKey, path_to},
    create_visitor,
    references::esm::{
        EsmAssetReference,
        base::{
            ExportCapture, ImportSource, ReferencedAsset, ReferencedAssetIdent,
            can_capture_export_value,
        },
        export::is_export_no_side_effects,
    },
    swc_comments::MutableComments,
    utils::unparen,
};

#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode, Hash)]
struct EsmBinding {
    export: Option<RcStr>,
    namespace_member: Option<RcStr>,
    ast_path: AstPathId,
    namespace_access: Option<NamespaceAccess>,
}

impl EsmBinding {
    /// Whether the access has to go through the namespace rather than a captured local, see
    /// [`NamespaceAccess::keeps_namespace`]. Anything but a namespace member access never does.
    fn keeps_namespace(&self, maybe_uses_this: bool) -> bool {
        self.namespace_access
            .is_some_and(|access| access.keeps_namespace(maybe_uses_this))
    }
}

#[derive(Default, Clone, Debug)]
pub struct EsmBindingsBuilder {
    bindings: FxIndexMap<ResolvedVc<EsmAssetReference>, Vec<EsmBinding>>,
}

#[derive(Default, Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode, Hash)]
pub struct EsmBindings {
    #[allow(clippy::type_complexity)]
    bindings: Box<[(ResolvedVc<EsmAssetReference>, Box<[EsmBinding]>)]>,
}

impl EsmBindingsBuilder {
    /// `namespace_access` says how a namespace member access such as `ns.f` is used, which decides
    /// whether it can read a captured local. It is `None` when the binding is not one.
    pub fn add(
        &mut self,
        reference: ResolvedVc<EsmAssetReference>,
        export: Option<RcStr>,
        ast_path: AstPathId,
        namespace_access: Option<NamespaceAccess>,
    ) {
        self.add_with_namespace_member(reference, export, None, ast_path, namespace_access);
    }

    pub fn add_with_namespace_member(
        &mut self,
        reference: ResolvedVc<EsmAssetReference>,
        export: Option<RcStr>,
        namespace_member: Option<RcStr>,
        ast_path: AstPathId,
        namespace_access: Option<NamespaceAccess>,
    ) {
        self.bindings
            .entry(reference)
            .or_default()
            .push(EsmBinding {
                export,
                namespace_member,
                ast_path,
                namespace_access,
            });
    }

    pub fn build(self) -> Option<EsmBindings> {
        if self.bindings.is_empty() {
            return None;
        }

        Some(EsmBindings {
            bindings: self
                .bindings
                .into_iter()
                .map(|(k, v)| (k, v.into_boxed_slice()))
                .collect(),
        })
    }
}

impl EsmBindings {
    pub async fn code_generation(
        &self,
        trie: &AstPathTrie,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        scope_hoisting_context: ScopeHoistingContext<'_>,
        importer: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    ) -> Result<CodeGeneration> {
        let mut visitors = vec![];
        let mut captures = vec![];
        // Captures are assigned after all of this module's imports have been evaluated. When an
        // evaluation cycle lets another module read this module's exports before that, i.e. when
        // this module is a circuit breaker, that module can call one of this module's hoisted
        // functions, which would then read a capture that is still `undefined`. Such a module keeps
        // reading through the namespace. A module that is not a circuit breaker has finished
        // evaluating before anything can read its exports, so its functions only run once its
        // captures are assigned. Only looked up once a capture is possible.
        let mut importer_is_circuit_breaker = None;
        let generated_comments = MutableComments::default();
        let mut has_no_side_effects = false;

        let unused_references = chunking_context.unused_references();

        enum ImportedIdent {
            Module(ReferencedAssetIdent, Option<Ident>),
            None,
            /// Empty module (alias set to `false`): namespace imports resolve to `{}`.
            Empty,
            Unresolvable,
        }

        /// What one export of a reference resolves to, shared by all its uses.
        struct ResolvedExport {
            ident: Option<ReferencedAssetIdent>,
            /// Asked for on first use, since a write never needs it.
            capture: Option<ExportCapture>,
        }

        for (reference, bindings) in &self.bindings {
            if unused_references
                .contains_key(&ResolvedVc::upcast(*reference))
                .await?
            {
                continue;
            }
            let imported_module = reference.get_referenced_asset().await?;

            let mut exports_cache: FxHashMap<Option<RcStr>, ResolvedExport> = FxHashMap::default();
            let mut purity_cache: FxHashMap<(RcStr, Option<RcStr>), bool> = FxHashMap::default();
            for binding in bindings {
                let EsmBinding {
                    export,
                    namespace_member,
                    ast_path,
                    ..
                } = binding;
                // Whether calling the export could observe `this`, conservatively true until the
                // capture analysis below says otherwise.
                let mut maybe_uses_this = true;
                let no_side_effects = if let (ReferencedAsset::Some(module), Some(export)) =
                    (&imported_module, export)
                {
                    match purity_cache.entry((export.clone(), namespace_member.clone())) {
                        std::collections::hash_map::Entry::Vacant(entry) => {
                            let pure = *is_export_no_side_effects(
                                **module,
                                export.clone(),
                                namespace_member.clone(),
                            )
                            .await?;
                            entry.insert(pure);
                            pure
                        }
                        std::collections::hash_map::Entry::Occupied(entry) => *entry.get(),
                    }
                } else {
                    false
                };
                has_no_side_effects |= no_side_effects;
                let imported_ident = match &imported_module {
                    ReferencedAsset::None => ImportedIdent::None,
                    ReferencedAsset::Empty => {
                        if export.is_some() {
                            // Named/default binding from an empty module → `undefined`
                            ImportedIdent::None
                        } else {
                            // Namespace import from an empty module → `{}`
                            ImportedIdent::Empty
                        }
                    }
                    imported_module => {
                        let ResolvedExport { ident, capture } = match exports_cache
                            .entry(export.clone())
                        {
                            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                            std::collections::hash_map::Entry::Vacant(entry) => {
                                entry.insert(ResolvedExport {
                                    ident: imported_module
                                        .get_ident(
                                            chunking_context,
                                            export.clone(),
                                            scope_hoisting_context,
                                        )
                                        .await?,
                                    capture: None,
                                })
                            }
                        };
                        match ident {
                            Some(imported_ident) => {
                                let export_capture =
                                    match (imported_module, &*imported_ident, export) {
                                        // A write keeps the namespace whatever the export is, so it
                                        // is
                                        // not worth asking.
                                        _ if binding.namespace_access
                                            == Some(NamespaceAccess::Write) =>
                                        {
                                            None
                                        }
                                        (
                                            ReferencedAsset::Some(module),
                                            ReferencedAssetIdent::Module {
                                                import_source: ImportSource::Module { asset, .. },
                                                export: Some(_),
                                                ..
                                            },
                                            Some(export),
                                        ) => {
                                            if capture.is_none() {
                                                *capture = Some(
                                                    can_capture_export_value(
                                                        *asset,
                                                        *module,
                                                        export.clone(),
                                                        chunking_context,
                                                    )
                                                    .await?,
                                                );
                                            }
                                            capture.as_ref()
                                        }
                                        _ => None,
                                    };
                                let export_capture = match export_capture {
                                    Some(c) if c.value_binding_name.is_some() => {
                                        let is_circuit_breaker = match importer_is_circuit_breaker {
                                            Some(is_circuit_breaker) => is_circuit_breaker,
                                            None => {
                                                let is_circuit_breaker = chunking_context
                                                    .module_export_usage(*ResolvedVc::upcast(
                                                        importer,
                                                    ))
                                                    .await?
                                                    .is_circuit_breaker;
                                                importer_is_circuit_breaker =
                                                    Some(is_circuit_breaker);
                                                is_circuit_breaker
                                            }
                                        };
                                        (!is_circuit_breaker).then_some(c)
                                    }
                                    c => c,
                                };
                                // Nothing is known about anything else, so it is read through the
                                // namespace and called with it as the receiver.
                                maybe_uses_this = export_capture.is_none_or(|c| c.maybe_uses_this);
                                // Capturing an import is only safe when the access does not need
                                // to go through the namespace, see `NamespaceAccess`.
                                let value_binding = if !binding.keeps_namespace(maybe_uses_this)
                                    && let Some(binding_name) =
                                        export_capture.and_then(|c| c.value_binding_name.as_ref())
                                    && let ReferencedAssetIdent::Module {
                                        import_source,
                                        ctxt,
                                        export: Some(export),
                                    } = &*imported_ident
                                {
                                    let binding_ident = Ident::new(
                                        binding_name.as_str().into(),
                                        DUMMY_SP,
                                        // The name is unique to the value, see
                                        // `ExportCapture::value_binding_name`, so it needs no
                                        // syntax context. When several merged modules declare
                                        // it, renaming the merged modules apart gives each
                                        // declaration its own name, so a `const` is never
                                        // declared twice in one scope.
                                        Default::default(),
                                    );
                                    captures.push(ValueBindingCapture {
                                        namespace_ident: import_source.namespace_ident().into(),
                                        ctxt: *ctxt,
                                        export: export.clone(),
                                        binding: binding_ident.clone(),
                                    });
                                    Some(binding_ident)
                                } else {
                                    None
                                };
                                ImportedIdent::Module(imported_ident.clone(), value_binding)
                            }
                            // The reference inserts a throw for unresolvable requests
                            None if matches!(imported_module, ReferencedAsset::Unresolvable) => {
                                ImportedIdent::Unresolvable
                            }
                            // There is nothing to bind to, e.g. a statically missing export of a
                            // module merged into the same scope hoisting group
                            None => ImportedIdent::None,
                        }
                    }
                };

                // Walk up from the binding towards the root, stopping at the innermost node kind we
                // know how to rewrite.
                let mut ast_path = *ast_path;
                loop {
                    match trie.get(ast_path) {
                        // Shorthand properties get special treatment because we need to rewrite
                        // them to normal key-value pairs.
                        Some(AstParentKind::Prop(PropField::Shorthand)) => {
                            ast_path = trie.parent_or_root(ast_path);
                            visitors.push(create_visitor!(
                                exact,
                                trie,
                                ast_path,
                                visit_mut_prop,
                                |prop: &mut Prop| {
                                    if let Prop::Shorthand(ident) = prop {
                                        match &imported_ident {
                                            ImportedIdent::Module(
                                                imported_ident,
                                                value_binding,
                                            ) => {
                                                *prop = Prop::KeyValue(KeyValueProp {
                                                    key: PropName::Ident(ident.clone().into()),
                                                    value: Box::new(
                                                        value_binding.as_ref().map_or_else(
                                                            || {
                                                                imported_ident
                                                                    .as_expr(ident.span, false)
                                                            },
                                                            |binding| Expr::Ident(binding.clone()),
                                                        ),
                                                    ),
                                                });
                                            }
                                            ImportedIdent::None => {
                                                *prop = Prop::KeyValue(KeyValueProp {
                                                    key: PropName::Ident(ident.clone().into()),
                                                    value: Expr::undefined(ident.span),
                                                });
                                            }
                                            ImportedIdent::Empty => {
                                                use swc_core::quote;
                                                *prop = Prop::KeyValue(KeyValueProp {
                                                    key: PropName::Ident(ident.clone().into()),
                                                    value: Box::new(quote!("{}" as Expr)),
                                                });
                                            }
                                            ImportedIdent::Unresolvable => {
                                                // Do nothing, the reference will insert a throw
                                            }
                                        }
                                    }
                                }
                            ));
                            break;
                        }
                        // Any other expression can be replaced with the import accessor.
                        Some(AstParentKind::Expr(_)) => {
                            ast_path = trie.parent_or_root(ast_path);
                            // `ast_path` no longer names the trailing `Expr`, so it starts at the
                            // position the expression sits in.
                            let in_call = match &imported_ident {
                                ImportedIdent::Module(..) => {
                                    !binding.keeps_namespace(maybe_uses_this)
                                }
                                // Only the module case builds an expression that could be called.
                                _ => false,
                            } && is_this_receiver_position(enclosing_position(
                                trie.iter_rev(ast_path),
                            ));

                            let is_invocation_of = |path| {
                                let kind = trie.get(path);
                                (
                                    matches!(
                                        kind,
                                        Some(swc_core::ecma::visit::AstParentKind::Callee(
                                            CalleeField::Expr
                                        ))
                                    ),
                                    matches!(
                                        kind,
                                        Some(swc_core::ecma::visit::AstParentKind::TaggedTpl(
                                            TaggedTplField::Tag
                                        ))
                                    ),
                                )
                            };
                            // Classify the enclosing use while replacing only the imported base.
                            let mut usage_path = ast_path;
                            if namespace_member.is_some() {
                                usage_path = walk_up_through(
                                    trie,
                                    usage_path,
                                    swc_core::ecma::visit::AstParentKind::MemberExpr(
                                        MemberExprField::Obj,
                                    ),
                                    swc_core::ecma::visit::AstParentKind::Expr(ExprField::Member),
                                );
                            }
                            loop {
                                let next = walk_up_through(
                                    trie,
                                    usage_path,
                                    swc_core::ecma::visit::AstParentKind::ParenExpr(
                                        ParenExprField::Expr,
                                    ),
                                    swc_core::ecma::visit::AstParentKind::Expr(ExprField::Paren),
                                );
                                if next == usage_path {
                                    break;
                                }
                                usage_path = next;
                            }
                            let (is_call, is_tag) = is_invocation_of(usage_path);
                            // A leading comment can also prefix a wider call/tag chain when
                            // printed and re-parsed. Leave those invocations unannotated rather
                            // than accidentally declaring the outer invocation pure as well.
                            let annotate_invocation = no_side_effects
                                && (is_call || is_tag)
                                && !is_chained_invocation(trie, usage_path);
                            if no_side_effects
                                && matches!(
                                    trie.get(usage_path),
                                    Some(AstParentKind::VarDeclarator(VarDeclaratorField::Init))
                                )
                            {
                                // Inspect the declarator, not just its initializer's path: a
                                // destructuring pattern does not bind the annotated value itself.
                                let generated_comments = generated_comments.clone();
                                visitors.push(create_visitor!(
                                    exact,
                                    trie,
                                    trie.parent_or_root(usage_path),
                                    visit_mut_var_declarator,
                                    |declarator: &mut VarDeclarator| {
                                        if matches!(declarator.name, Pat::Ident(_))
                                            && let Some(init) = &declarator.init
                                        {
                                            generated_comments.add_leading(
                                                unparen(init).span().lo,
                                                Comment {
                                                    kind: CommentKind::Block,
                                                    span: DUMMY_SP,
                                                    text: atom!("#__NO_SIDE_EFFECTS__"),
                                                },
                                            );
                                        }
                                    }
                                ));
                            }
                            let generated_comments = generated_comments.clone();

                            visitors.push(create_visitor!(
                                exact,
                                trie,
                                ast_path,
                                visit_mut_expr,
                                |expr: &mut Expr| {
                                    if annotate_invocation {
                                        generated_comments.add_leading(
                                            expr.span().lo,
                                            Comment {
                                                kind: CommentKind::Block,
                                                span: DUMMY_SP,
                                                text: atom!("#__PURE__"),
                                            },
                                        );
                                    }
                                    match &imported_ident {
                                        ImportedIdent::Module(imported_ident, value_binding) => {
                                            *expr = value_binding.as_ref().map_or_else(
                                                || imported_ident.as_expr(expr.span(), in_call),
                                                |binding| {
                                                    let mut binding = binding.clone();
                                                    if no_side_effects {
                                                        // The alias visitor attaches its marker to
                                                        // the rewritten initializer's span, which
                                                        // cannot be a dummy span.
                                                        binding.span = expr.span();
                                                    }
                                                    Expr::Ident(binding)
                                                },
                                            );
                                        }
                                        ImportedIdent::None => {
                                            *expr = *Expr::undefined(expr.span());
                                        }
                                        ImportedIdent::Empty => {
                                            use swc_core::quote;
                                            *expr = quote!("{}" as Expr);
                                        }
                                        ImportedIdent::Unresolvable => {
                                            // Do nothing, the reference will insert a throw
                                        }
                                    }
                                }
                            ));
                            break;
                        }
                        // We need to handle LHS because of code like
                        // (function (RouteKind1){})(RouteKind || RouteKind = {})
                        Some(AstParentKind::SimpleAssignTarget(_)) => {
                            ast_path = trie.parent_or_root(ast_path);

                            visitors.push(create_visitor!(
                                exact,
                                trie,
                                ast_path,
                                visit_mut_simple_assign_target,
                                |l: &mut SimpleAssignTarget| {
                                    use swc_core::common::Spanned;
                                    match &imported_ident {
                                        ImportedIdent::Module(imported_ident, _) => {
                                            *l = imported_ident
                                                .as_expr_individual(l.span())
                                                .map_either(
                                                    |i| SimpleAssignTarget::Ident(i.into()),
                                                    SimpleAssignTarget::Member,
                                                )
                                                .into_inner();
                                        }
                                        ImportedIdent::None | ImportedIdent::Empty => {
                                            // Do nothing, cannot assign to `undefined` or `{}`
                                        }
                                        ImportedIdent::Unresolvable => {
                                            // Do nothing, the reference will insert a throw
                                        }
                                    }
                                }
                            ));
                            break;
                        }
                        Some(_) => {
                            ast_path = trie.parent_or_root(ast_path);
                        }
                        None => break,
                    }
                }
            }
        }

        // A capture is declared `const` where the environment supports it, so that it keeps two
        // errors of the import binding it replaces: an assignment throws a `TypeError`, and a read
        // before the capture is assigned throws a `ReferenceError` from the temporal dead zone.
        // Neither is expected: assignments to imports are rejected when parsing, and a module whose
        // functions could run before its captures are assigned does not capture, see
        // `importer_is_circuit_breaker`. Older environments get `var`, which would instead mutate
        // the local or read `undefined`, the same trade-off `EsmModuleItem` makes for
        // `export default <expr>`. Only read once there is a capture, so that modules without one
        // don't depend on the target environment.
        let kind = if captures.is_empty() {
            VarDeclKind::Var
        } else if *chunking_context
            .environment()
            .runtime_versions()
            .supports_block_scoping()
            .await?
        {
            VarDeclKind::Const
        } else {
            VarDeclKind::Var
        };
        let mut code_gen = CodeGeneration::new(
            visitors,
            captures
                .into_iter()
                .map(|capture| capture.into_hoisted_stmt(kind))
                .collect(),
            vec![],
            vec![],
            vec![],
        );
        if has_no_side_effects {
            code_gen.comments = Some(generated_comments);
        }
        Ok(code_gen)
    }
}

/// A named export captured into a local value binding by a use site.
struct ValueBindingCapture {
    namespace_ident: RcStr,
    ctxt: Option<SyntaxContext>,
    export: RcStr,
    binding: Ident,
}

impl ValueBindingCapture {
    /// The hoisted `<kind> <binding> = <namespace>["<export>"]` declaration.
    fn into_hoisted_stmt(self, kind: VarDeclKind) -> CodeGenerationHoistedStmt {
        let namespace = Ident::new(
            self.namespace_ident.as_str().into(),
            DUMMY_SP,
            self.ctxt.unwrap_or_default(),
        );
        // Always a single declarator. Declarations reading the same namespace are combined later,
        // and only then is it known whether there are enough of them for a destructuring to be
        // worth it.
        let decl = VarDecl {
            span: DUMMY_SP,
            kind,
            declare: false,
            ctxt: Default::default(),
            decls: vec![VarDeclarator {
                span: DUMMY_SP,
                name: Pat::Ident(self.binding.into()),
                init: Some(Box::new(Expr::Member(MemberExpr {
                    // `PURE_SP` emits a `/*#__PURE__*/` annotation, see `namespace_read_decl` in
                    // `lib.rs` and https://github.com/javascript-compiler-hints/compiler-notations-spec/issues/16.
                    span: PURE_SP,
                    obj: Box::new(Expr::Ident(namespace)),
                    prop: MemberProp::Computed(ComputedPropName {
                        span: DUMMY_SP,
                        expr: Box::new(Expr::Lit(Lit::Str(Str {
                            span: DUMMY_SP,
                            value: self.export.as_str().into(),
                            raw: None,
                        }))),
                    }),
                }))),
                definite: false,
            }],
        };

        // Keyed only by the namespace, so every declaration reading it merges into one statement,
        // including those from other use sites and sibling code gens: one source import can be
        // split into a separate reference per named export.
        CodeGenerationHoistedStmt::new(
            HoistedStmtKey::MergedValueBindings {
                namespace_ident: self.namespace_ident,
                ctxt: self.ctxt,
            },
            Stmt::Decl(Decl::Var(Box::new(decl))),
        )
    }
}

/// Whether the invoked binding's result is the base of a wider invocation chain.
fn is_chained_invocation(trie: &AstPathTrie, usage_path: AstPathId) -> bool {
    use swc_core::ecma::visit::AstParentKind;

    let mut path = path_to(trie, usage_path, |kind| {
        matches!(
            kind,
            AstParentKind::Expr(ExprField::Call | ExprField::TaggedTpl)
        )
    });
    loop {
        let next = walk_up_through(
            trie,
            path,
            AstParentKind::ParenExpr(ParenExprField::Expr),
            AstParentKind::Expr(ExprField::Paren),
        );
        if next == path {
            break;
        }
        path = next;
    }
    matches!(
        trie.get(path),
        Some(
            AstParentKind::Callee(CalleeField::Expr)
                | AstParentKind::TaggedTpl(TaggedTplField::Tag)
                | AstParentKind::MemberExpr(MemberExprField::Obj)
                | AstParentKind::OptCall(_)
                | AstParentKind::NewExpr(_)
        )
    )
}

/// Skip a known wrapper around a binding when classifying its use site.
fn walk_up_through(
    trie: &AstPathTrie,
    path: AstPathId,
    field: swc_core::ecma::visit::AstParentKind,
    wrapper: swc_core::ecma::visit::AstParentKind,
) -> AstPathId {
    if trie.get(path) != Some(field) {
        return path;
    }
    let parent = trie.parent_or_root(path);
    if trie.get(parent) == Some(wrapper) {
        trie.parent_or_root(parent)
    } else {
        parent
    }
}
