use anyhow::{Result, bail};
use rustc_hash::FxHashSet;
use swc_core::{
    common::{GLOBALS, Mark, source_map::SmallPos},
    ecma::ast::{
        ArrowExpr, CallExpr, Callee, Class, ComputedPropName, Expr, ExprOrSpread, ExprStmt,
        Function, Ident, ImportDecl, MemberExpr, MemberProp, Program, ReturnStmt, Stmt, ThisExpr,
    },
};
use tracing::Instrument;
use turbo_rcstr::RcStr;
use turbo_tasks::{ResolvedVc, Vc};
use turbopack_core::{
    issue::{IssueExt, IssueSource},
    reference::ModuleReference,
    resolve::ModulePart,
};

use crate::{
    EcmascriptModuleAsset, EcmascriptParsable, ModuleTypeResult, SpecifiedModuleType,
    analyzer::imports::{ImportAnnotations, ImportedSymbol},
    chunk::EcmascriptExports,
    module_fragments::{part_of_module, split_module},
    parse::ParseResult,
    references::{
        TURBOPACK_HELPER_WTF8,
        esm::{EsmAssetReference, EsmAssetReferenceOptions, EsmExports},
        type_issue::SpecifiedModuleTypeIssue,
    },
    runtime_functions::{TURBOPACK_EXPORT_NAMESPACE, TURBOPACK_EXPORT_VALUE},
};

#[turbo_tasks::value]
pub struct EcmascriptExportsAnalysis {
    pub exports: ResolvedVc<EcmascriptExports>,
    /// For [`EcmascriptExports::Value`]: whether the value is exported by a single top-level
    /// `__turbopack_export_value__(expr);` statement (see [`find_export_value_statement`]), so
    /// that the module can be merged like a module with `export default expr`.
    pub mergeable_export_value: bool,
    pub import_references: Box<[ResolvedVc<EsmAssetReference>]>,
    pub esm_reexport_reference_idxs: Box<[usize]>,
    pub esm_evaluation_reference_idxs: Box<[usize]>,
}

#[turbo_tasks::function]
pub async fn compute_ecmascript_module_exports(
    module: ResolvedVc<EcmascriptModuleAsset>,
    part: Option<ModulePart>,
) -> Result<Vc<EcmascriptExportsAnalysis>> {
    let raw_module = module.await?;
    let source = raw_module.source;
    let options = raw_module.options.await?;
    let import_externals = options.import_externals;

    let parsed = if let Some(part) = part {
        let split_data = split_module(*module);
        part_of_module(split_data, part)
    } else {
        module.failsafe_parse()
    };

    let parsed = parsed.await?;
    let ParseResult::Ok {
        program,
        eval_context,
        globals,
        ..
    } = &*parsed
    else {
        return Ok(EcmascriptExportsAnalysis {
            exports: EcmascriptExports::Unknown.resolved_cell(),
            mergeable_export_value: false,
            import_references: Box::new([]),
            esm_reexport_reference_idxs: Box::new([]),
            esm_evaluation_reference_idxs: Box::new([]),
        }
        .cell());
    };

    let ModuleTypeResult {
        module_type: specified_type,
        ..
    } = *module.determine_module_type().await?;

    let inner_assets = if let Some(assets) = raw_module.inner_assets {
        Some(assets.await?)
    } else {
        None
    };

    let mut esm_reexport_reference_idxs: Vec<usize> = vec![];
    let mut esm_evaluation_reference_idxs: Vec<usize> = vec![];
    let namespace_reexports: FxHashSet<usize> =
        eval_context.imports.reexport_namespaces().collect();

    let span = tracing::trace_span!("esm import references");
    let import_references = async {
        let mut import_references = Vec::with_capacity(eval_context.imports.references().len());
        for (i, r) in eval_context.imports.references().enumerate() {
            let mut should_add_evaluation = false;

            let resolve_override = if let Some(inner_assets) = &inner_assets
                && let Some(req) = r.module_path.as_str()
                && let Some(a) = inner_assets.get(req)
            {
                Some(*a)
            } else {
                None
            };

            let reference = EsmAssetReference::new(
                module,
                ResolvedVc::upcast(module),
                RcStr::from(&*r.module_path.to_string_lossy()),
                EsmAssetReferenceOptions {
                    issue_source: IssueSource::from_swc_offsets(
                        source,
                        r.span.lo.to_u32(),
                        r.span.hi.to_u32(),
                    ),
                    annotations: r.annotations.as_ref().map(|a| (**a).clone()),
                    export_name: match &r.imported_symbol {
                        &ImportedSymbol::ModuleEvaluation => {
                            should_add_evaluation = true;
                            Some(ModulePart::evaluation())
                        }
                        ImportedSymbol::Symbol(name) => Some(ModulePart::export((&**name).into())),
                        ImportedSymbol::PartEvaluation(part_id)
                        | ImportedSymbol::Part(part_id)
                        | ImportedSymbol::PartBinding(part_id, _) => {
                            if !options.module_fragments_enabled {
                                bail!(
                                    "Internal imports only exist in reexports only mode when \
                                     importing {:?} from {}",
                                    r.imported_symbol,
                                    r.module_path.to_string_lossy()
                                );
                            }
                            if matches!(&r.imported_symbol, ImportedSymbol::PartEvaluation(_)) {
                                should_add_evaluation = true;
                            }
                            Some(ModulePart::internal(*part_id))
                        }
                        ImportedSymbol::Exports | ImportedSymbol::ExportsBinding(_) => {
                            options.module_fragments_enabled.then(ModulePart::exports)
                        }
                    },
                    import_usage: eval_context
                        .imports
                        .import_usage
                        .get(&i)
                        .cloned()
                        .unwrap_or_default(),
                    import_externals,
                    module_fragments_enabled: options.module_fragments_enabled,
                    export_usage_passthrough: namespace_reexports.contains(&i).then_some(false),
                    evaluation_only: matches!(r.imported_symbol, ImportedSymbol::PartEvaluation(_)),
                    internal_binding: match &r.imported_symbol {
                        ImportedSymbol::PartBinding(_, name)
                        | ImportedSymbol::ExportsBinding(name) => Some(name.as_str().into()),
                        _ => None,
                    },
                    resolve_override,
                },
            )
            .await?
            .resolved_cell();

            import_references.push(reference);
            if should_add_evaluation {
                esm_evaluation_reference_idxs.push(i);
            }
        }
        anyhow::Ok(import_references)
    }
    .instrument(span)
    .await?;

    let span = tracing::trace_span!("exports");
    let exports = async {
        let esm_star_exports: Vec<ResolvedVc<Box<dyn ModuleReference>>> = eval_context
            .imports
            .reexport_namespaces()
            .map(|i| ResolvedVc::upcast(import_references[i]))
            .collect();
        let esm_exports = eval_context
            .imports
            .as_esm_exports(&import_references, eval_context)?;

        for idx in eval_context.imports.reexports_reference_idxs() {
            esm_reexport_reference_idxs.push(idx);
        }

        anyhow::Ok(
            if !esm_exports.is_empty() || !esm_star_exports.is_empty() {
                if specified_type == SpecifiedModuleType::CommonJs {
                    SpecifiedModuleTypeIssue {
                        // TODO(PACK-4879): this should point at one of the exports
                        source: IssueSource::from_source_only(source),
                        specified_type,
                    }
                    .resolved_cell()
                    .emit();
                }

                let esm_exports = EsmExports {
                    exports: esm_exports,
                    star_exports: esm_star_exports,
                    mangle_export_names: options.mangle_export_names,
                }
                .cell();

                EcmascriptExports::EsmExports(esm_exports.to_resolved().await?)
            } else if specified_type == SpecifiedModuleType::EcmaScript {
                // A top-level `this` is `undefined` in ESM, so it doesn't indicate CommonJS.
                match detect_dynamic_export(program, false) {
                    DetectedDynamicExportType::CommonJs => {
                        SpecifiedModuleTypeIssue {
                            // TODO(PACK-4879): this should point at the source location of the
                            // commonjs export
                            source: IssueSource::from_source_only(source),
                            specified_type,
                        }
                        .resolved_cell()
                        .emit();

                        EcmascriptExports::EsmExports(
                            EsmExports {
                                exports: Default::default(),
                                star_exports: Default::default(),
                                mangle_export_names: options.mangle_export_names,
                            }
                            .resolved_cell(),
                        )
                    }
                    DetectedDynamicExportType::Namespace => EcmascriptExports::DynamicNamespace,
                    DetectedDynamicExportType::Value => EcmascriptExports::Value,
                    DetectedDynamicExportType::UsingModuleDeclarations
                    | DetectedDynamicExportType::None => EcmascriptExports::EsmExports(
                        EsmExports {
                            exports: Default::default(),
                            star_exports: Default::default(),
                            mangle_export_names: options.mangle_export_names,
                        }
                        .resolved_cell(),
                    ),
                }
            } else {
                // A top-level `this` is `module.exports` in CommonJS.
                match detect_dynamic_export(program, true) {
                    DetectedDynamicExportType::CommonJs => EcmascriptExports::CommonJs(None),
                    DetectedDynamicExportType::Namespace => EcmascriptExports::DynamicNamespace,
                    DetectedDynamicExportType::Value => EcmascriptExports::Value,
                    DetectedDynamicExportType::UsingModuleDeclarations => {
                        EcmascriptExports::EsmExports(
                            EsmExports {
                                exports: Default::default(),
                                star_exports: Default::default(),
                                mangle_export_names: options.mangle_export_names,
                            }
                            .resolved_cell(),
                        )
                    }
                    DetectedDynamicExportType::None => EcmascriptExports::EmptyCommonJs,
                }
            }
            .resolved_cell(),
        )
    }
    .instrument(span)
    .await?;

    let mergeable_export_value = matches!(*exports.await?, EcmascriptExports::Value)
        // Merged modules are strict, so only sources which are already strict can be merged.
        && (eval_context.imports.strict || eval_context.is_esm(specified_type))
        && GLOBALS.set(globals, || {
            find_export_value_statement(program, eval_context.unresolved_mark).is_some()
        });

    Ok(EcmascriptExportsAnalysis {
        exports,
        mergeable_export_value,
        import_references: import_references.into_boxed_slice(),
        esm_reexport_reference_idxs: esm_reexport_reference_idxs.into_boxed_slice(),
        esm_evaluation_reference_idxs: esm_evaluation_reference_idxs.into_boxed_slice(),
    }
    .cell())
}

#[derive(Debug)]
enum DetectedDynamicExportType {
    CommonJs,
    Namespace,
    Value,
    None,
    UsingModuleDeclarations,
}

// TODO move into ImportMap
/// Detects how a module without ESM exports exposes its exports. When
/// `top_level_this_is_exports` is set, a `this` bound to the module scope counts as a
/// CommonJS `exports` reference.
fn detect_dynamic_export(
    p: &Program,
    top_level_this_is_exports: bool,
) -> DetectedDynamicExportType {
    use swc_core::ecma::visit::{Visit, VisitWith, visit_obj_and_computed};

    if let Program::Module(m) = p {
        // Check for imports/exports
        if m.body.iter().any(|item| {
            item.as_module_decl().is_some_and(|module_decl| {
                module_decl.as_import().is_none_or(|import| {
                    !is_turbopack_helper_import(import) && !is_swc_helper_import(import)
                })
            })
        }) {
            return DetectedDynamicExportType::UsingModuleDeclarations;
        }
    }

    struct Visitor {
        cjs: bool,
        value: bool,
        namespace: bool,
        found: bool,
        top_level_this_is_exports: bool,
        /// How many enclosing scopes rebind `this` (non-arrow functions and classes).
        this_binding_depth: usize,
    }

    impl Visitor {
        fn with_this_binding(&mut self, visit: impl FnOnce(&mut Self)) {
            self.this_binding_depth += 1;
            visit(self);
            self.this_binding_depth -= 1;
        }
    }

    impl Visit for Visitor {
        visit_obj_and_computed!();

        fn visit_ident(&mut self, i: &Ident) {
            // The detection is not perfect, it might have some false positives, e. g. in
            // cases where `module` is used in some other way. e. g. `const module = 42;`.
            // But a false positive doesn't break anything, it only opts out of some
            // optimizations, which is acceptable.
            if &*i.sym == "module" || &*i.sym == "exports" {
                self.cjs = true;
                self.found = true;
            }
            if &*i.sym == "__turbopack_export_value__" {
                self.value = true;
                self.found = true;
            }
            if &*i.sym == "__turbopack_export_namespace__" {
                self.namespace = true;
                self.found = true;
            }
        }

        fn visit_this_expr(&mut self, _: &ThisExpr) {
            // A free `this` aliases `module.exports`.
            if self.top_level_this_is_exports && self.this_binding_depth == 0 {
                self.cjs = true;
                self.found = true;
            }
        }

        // Arrow functions keep the outer `this`; non-arrow functions (including object
        // methods, getters and setters) and classes rebind it. A class is treated as a
        // whole: `this` in a computed member key is missed, which is acceptable.
        fn visit_function(&mut self, n: &Function) {
            self.with_this_binding(|this| n.visit_children_with(this));
        }

        fn visit_class(&mut self, n: &Class) {
            self.with_this_binding(|this| n.visit_children_with(this));
        }

        fn visit_expr(&mut self, n: &Expr) {
            if self.found {
                return;
            }

            if let Expr::Member(member) = n
                && member.obj.is_ident_ref_to("__turbopack_context__")
                && let MemberProp::Ident(prop) = &member.prop
            {
                const TURBOPACK_EXPORT_VALUE_SHORTCUT: &str = TURBOPACK_EXPORT_VALUE.shortcut;
                const TURBOPACK_EXPORT_NAMESPACE_SHORTCUT: &str =
                    TURBOPACK_EXPORT_NAMESPACE.shortcut;
                match &*prop.sym {
                    TURBOPACK_EXPORT_VALUE_SHORTCUT => {
                        self.value = true;
                        self.found = true;
                    }
                    TURBOPACK_EXPORT_NAMESPACE_SHORTCUT => {
                        self.namespace = true;
                        self.found = true;
                    }
                    _ => {}
                }
            }

            n.visit_children_with(self);
        }

        fn visit_stmt(&mut self, n: &Stmt) {
            if self.found {
                return;
            }
            n.visit_children_with(self);
        }
    }

    let mut v = Visitor {
        cjs: false,
        value: false,
        namespace: false,
        found: false,
        top_level_this_is_exports,
        this_binding_depth: 0,
    };
    p.visit_with(&mut v);
    if v.cjs {
        DetectedDynamicExportType::CommonJs
    } else if v.value {
        DetectedDynamicExportType::Value
    } else if v.namespace {
        DetectedDynamicExportType::Namespace
    } else {
        DetectedDynamicExportType::None
    }
}

/// Finds the statement exporting the module's value, if the value is exported by exactly one
/// top-level `__turbopack_export_value__(expr);` (or `__turbopack_context__.v(expr);`) statement
/// with a single argument, and the helper isn't used (or shadowed) anywhere else. Returns the index
/// of the statement in the program body.
///
/// Such a module behaves like a module with `export default expr`, so it can be merged. To be safe,
/// it must also not use the bindings of a CommonJS module factory (`module`, `exports`, a
/// module-level `this` or `arguments`), which a merged module doesn't provide, and not `return`
/// from the module factory.
///
/// Must be called with the `GLOBALS` of the parsed program set.
pub fn find_export_value_statement(p: &Program, unresolved_mark: Mark) -> Option<usize> {
    use swc_core::ecma::visit::{Visit, VisitWith};

    const TURBOPACK_EXPORT_VALUE_SHORTCUT: &str = TURBOPACK_EXPORT_VALUE.shortcut;

    /// Counts the uses of the export value helper, and whether the module might use the helper in
    /// a way that isn't a plain call, or use the bindings of a CommonJS module factory.
    struct Visitor {
        unresolved_mark: Mark,
        uses: usize,
        unsupported: bool,
        /// How many enclosing scopes rebind `this` and `arguments` (non-arrow functions and
        /// class bodies).
        this_binding_depth: usize,
        /// How many enclosing functions (including arrow functions and class bodies) a `return`
        /// would leave. A module-level `return` would leave the merged module factory.
        function_depth: usize,
        /// The depths outside of the enclosing class bodies, for their computed keys, which are
        /// evaluated outside of the class body. Conservatively also used for computed keys nested
        /// deeper in a class body.
        class_outer_depths: Vec<(usize, usize)>,
    }

    impl Visitor {
        fn is_free(&self, i: &Ident) -> bool {
            i.ctxt.outer() == self.unresolved_mark
        }

        fn with_function(&mut self, rebinds_this: bool, visit: impl FnOnce(&mut Self)) {
            let this_increment = usize::from(rebinds_this);
            self.this_binding_depth += this_increment;
            self.function_depth += 1;
            visit(self);
            self.function_depth -= 1;
            self.this_binding_depth -= this_increment;
        }
    }

    impl Visit for Visitor {
        fn visit_ident(&mut self, i: &Ident) {
            match &*i.sym {
                "__turbopack_export_value__" => {
                    if self.is_free(i) {
                        self.uses += 1;
                    } else {
                        // A local binding shadowing the helper.
                        self.unsupported = true;
                    }
                }
                // Any use of the context other than a static member access could reach the
                // helper, e.g. `const c = __turbopack_context__; c.v(x)`.
                "__turbopack_context__" => self.unsupported = true,
                // Bindings of the CommonJS module factory.
                "module" | "exports" if self.is_free(i) => self.unsupported = true,
                "arguments" if self.this_binding_depth == 0 => self.unsupported = true,
                _ => {}
            }
        }

        fn visit_this_expr(&mut self, _: &ThisExpr) {
            if self.this_binding_depth == 0 {
                self.unsupported = true;
            }
        }

        fn visit_function(&mut self, n: &Function) {
            self.with_function(true, |this| n.visit_children_with(this));
        }

        fn visit_arrow_expr(&mut self, n: &ArrowExpr) {
            self.with_function(false, |this| n.visit_children_with(this));
        }

        fn visit_class(&mut self, n: &Class) {
            // Decorators and the heritage are evaluated outside of the class body.
            n.decorators.visit_with(self);
            n.super_class.visit_with(self);
            self.class_outer_depths
                .push((self.this_binding_depth, self.function_depth));
            self.with_function(true, |this| n.body.visit_with(this));
            self.class_outer_depths.pop();
        }

        fn visit_computed_prop_name(&mut self, n: &ComputedPropName) {
            let Some(&(this_binding_depth, function_depth)) = self.class_outer_depths.last() else {
                n.visit_children_with(self);
                return;
            };
            let depths = (self.this_binding_depth, self.function_depth);
            (self.this_binding_depth, self.function_depth) = (this_binding_depth, function_depth);
            n.visit_children_with(self);
            (self.this_binding_depth, self.function_depth) = depths;
        }

        fn visit_return_stmt(&mut self, n: &ReturnStmt) {
            if self.function_depth == 0 {
                self.unsupported = true;
            }
            n.visit_children_with(self);
        }

        fn visit_member_expr(&mut self, n: &MemberExpr) {
            if let Expr::Ident(obj) = &*n.obj
                && &*obj.sym == "__turbopack_context__"
                && self.is_free(obj)
                && let MemberProp::Ident(prop) = &n.prop
            {
                if &*prop.sym == TURBOPACK_EXPORT_VALUE_SHORTCUT {
                    self.uses += 1;
                }
                return;
            }
            n.visit_children_with(self);
        }
    }

    fn is_export_value_call(stmt: &Stmt, unresolved_mark: Mark) -> bool {
        let Stmt::Expr(ExprStmt { expr, .. }) = stmt else {
            return false;
        };
        let Expr::Call(CallExpr {
            callee: Callee::Expr(callee),
            args,
            ..
        }) = &**expr
        else {
            return false;
        };
        let is_helper = match &**callee {
            Expr::Ident(i) => &*i.sym == "__turbopack_export_value__",
            Expr::Member(MemberExpr {
                obj,
                prop: MemberProp::Ident(prop),
                ..
            }) => {
                obj.as_ident().is_some_and(|obj| {
                    &*obj.sym == "__turbopack_context__" && obj.ctxt.outer() == unresolved_mark
                }) && &*prop.sym == TURBOPACK_EXPORT_VALUE_SHORTCUT
            }
            _ => false,
        };
        is_helper && matches!(&**args, [ExprOrSpread { spread: None, .. }])
    }

    let mut visitor = Visitor {
        unresolved_mark,
        uses: 0,
        unsupported: false,
        this_binding_depth: 0,
        function_depth: 0,
        class_outer_depths: Vec::new(),
    };
    p.visit_with(&mut visitor);
    if visitor.unsupported || visitor.uses != 1 {
        return None;
    }

    // The single use must be the callee of a top-level statement.
    match p {
        Program::Module(m) => m.body.iter().position(|item| {
            item.as_stmt()
                .is_some_and(|stmt| is_export_value_call(stmt, unresolved_mark))
        }),
        Program::Script(s) => s
            .body
            .iter()
            .position(|stmt| is_export_value_call(stmt, unresolved_mark)),
    }
}

pub fn is_turbopack_helper_import(import: &ImportDecl) -> bool {
    let annotations = ImportAnnotations::parse(import.with.as_deref());

    annotations.is_some_and(|a| a.get(&TURBOPACK_HELPER_WTF8).is_some())
}

pub fn is_swc_helper_import(import: &ImportDecl) -> bool {
    import.src.value.starts_with("@swc/helpers/")
}

#[cfg(test)]
mod tests {
    use swc_core::{
        common::{FileName, GLOBALS, Globals, Mark, SourceMap, sync::Lrc},
        ecma::{
            ast::EsVersion,
            parser::{EsSyntax, Syntax, parse_file_as_program},
            transforms::base::resolver,
            visit::VisitMutWith,
        },
    };

    use super::{DetectedDynamicExportType, detect_dynamic_export, find_export_value_statement};

    fn is_cjs(code: &str, top_level_this_is_exports: bool) -> bool {
        let cm = Lrc::new(SourceMap::default());
        let fm = cm.new_source_file(Lrc::new(FileName::Anon), code.to_string());
        let program = parse_file_as_program(
            &fm,
            Syntax::Es(Default::default()),
            EsVersion::latest(),
            None,
            &mut vec![],
        )
        .expect("Failed to parse");
        matches!(
            detect_dynamic_export(&program, top_level_this_is_exports),
            DetectedDynamicExportType::CommonJs
        )
    }

    #[test]
    fn module_scope_this_is_cjs() {
        assert!(is_cjs("this.a = 1", true));
        assert!(is_cjs("const f = () => { this.a = 1 }", true));
        assert!(is_cjs("function f() {} f(this)", true));
    }

    #[test]
    fn module_scope_this_is_not_cjs_in_esm() {
        assert!(!is_cjs("this.a = 1", false));
    }

    #[test]
    fn rebound_this_is_not_cjs() {
        assert!(!is_cjs("function f() { this.a = 1 }", true));
        assert!(!is_cjs("const f = function () { this.a = 1 }", true));
        assert!(!is_cjs("const o = { m() { this.a = 1 } }", true));
        assert!(!is_cjs("const o = { get a() { return this.b } }", true));
        assert!(!is_cjs("const o = { set a(v) { this.b = v } }", true));
        assert!(!is_cjs("class A { constructor() { this.a = 1 } }", true));
        assert!(!is_cjs(
            "class A { a = this.b; static { this.c = 1 } }",
            true
        ));
        assert!(!is_cjs("function f() { const g = () => this.a }", true));
    }

    /// The index of the mergeable export value statement of `code`, parsed as a script.
    fn export_value_statement(code: &str) -> Option<usize> {
        let cm = Lrc::new(SourceMap::default());
        let fm = cm.new_source_file(Lrc::new(FileName::Anon), code.to_string());
        GLOBALS.set(&Globals::new(), || {
            let mut program = parse_file_as_program(
                &fm,
                Syntax::Es(EsSyntax {
                    allow_return_outside_function: true,
                    ..Default::default()
                }),
                EsVersion::latest(),
                None,
                &mut vec![],
            )
            .expect("Failed to parse");
            let unresolved_mark = Mark::new();
            program.visit_mut_with(&mut resolver(unresolved_mark, Mark::new(), false));
            find_export_value_statement(&program, unresolved_mark)
        })
    }

    #[test]
    fn single_top_level_export_value_statement() {
        assert_eq!(
            export_value_statement("__turbopack_export_value__(1)"),
            Some(0)
        );
        assert_eq!(
            export_value_statement("const a = 1; __turbopack_context__.v(a)"),
            Some(1)
        );
        assert_eq!(
            export_value_statement(
                "__turbopack_export_value__(class A { m() { return this } [`k`] = this })"
            ),
            Some(0)
        );
        assert_eq!(
            export_value_statement("__turbopack_export_value__(() => { return 1 })"),
            Some(0)
        );
        // Object-literal methods, getters and setters have their own `this` and
        // `return` scope.
        assert_eq!(
            export_value_statement(
                "__turbopack_export_value__({ m() { return this.a }, get b() { return this.a }, \
                 set b(v) { this.a = v; return } })"
            ),
            Some(0)
        );
    }

    #[test]
    fn unsupported_export_value_statements() {
        for code in [
            // Not a single top-level call.
            "if (x) { __turbopack_export_value__(1) }",
            "__turbopack_export_value__(1); __turbopack_export_value__(2)",
            "__turbopack_export_value__(1, 2)",
            "__turbopack_export_value__(...a)",
            "const v = __turbopack_export_value__; v(1)",
            "const c = __turbopack_context__; c.v(1)",
            "function __turbopack_export_value__() {} __turbopack_export_value__(1)",
            // Uses the bindings or the scope of the CommonJS module factory.
            "__turbopack_export_value__(1); exports.a = 1",
            "__turbopack_export_value__(module)",
            "__turbopack_export_value__(this)",
            "__turbopack_export_value__(() => this)",
            "__turbopack_export_value__(arguments)",
            "__turbopack_export_value__(1); if (x) return",
            "__turbopack_export_value__(class extends this.A {})",
            "__turbopack_export_value__(class { [this.k] = 1 })",
        ] {
            assert_eq!(export_value_statement(code), None, "{code}");
        }
    }
}
