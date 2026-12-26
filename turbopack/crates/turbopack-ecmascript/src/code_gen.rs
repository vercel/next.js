use anyhow::Result;
use bincode::{Decode, Encode};
use swc_core::{
    common::SyntaxContext,
    ecma::{
        ast::{
            BlockStmt, CallExpr, Expr, FunctionBody, Lit, MemberExpr, ModuleDecl, ModuleItem, Pat,
            Program, Prop, SimpleAssignTarget, Stmt, Str, SwitchCase,
        },
        visit::AstParentKind,
    },
};
use turbo_rcstr::RcStr;
use turbo_tasks::{NonLocalValue, ResolvedVc, Vc, debug::ValueDebugFormat};
use turbopack_core::{chunk::ChunkingContext, reference::ModuleReference};

use crate::{
    ScopeHoistingContext,
    ast_path_trie::{AstPathId, AstPathTrie, AstPathTrieBuilder},
    chunk::{EcmascriptChunkPlaceable, EcmascriptExports},
    references::{
        amd::AmdDefineWithDependenciesCodeGen,
        cjs::{
            CjsExportsDropCodeGen, CjsRequireAssetReferenceCodeGen,
            CjsRequireResolveAssetReferenceCodeGen,
        },
        constant_condition::ConstantConditionCodeGen,
        constant_value::ConstantValueCodeGen,
        dynamic_expression::DynamicExpression,
        emit_collect::CollectReferenceCodeGen,
        esm::{
            EsmBindings, EsmModuleItem, ImportMetaBinding, ImportMetaRef,
            dynamic::EsmAsyncAssetReferenceCodeGen, module_id::EsmModuleIdAssetReferenceCodeGen,
            url::UrlAssetReferenceCodeGen,
        },
        exports_info::{ExportsInfoBinding, ExportsInfoRef},
        hot_module::ModuleHotReferenceCodeGen,
        ident::IdentReplacement,
        member::MemberReplacement,
        removal::RemovalCodeGen,
        require_context::RequireContextAssetReferenceCodeGen,
        service_worker::ServiceWorkerAssetReferenceCodeGen,
        worker::{WorkerAssetReferenceCodeGen, WorkerGlobalsReplacementCodeGen},
    },
    swc_comments::MutableComments,
};

#[derive(Default)]
pub struct CodeGeneration {
    /// ast nodes matching the span will be visitor by the visitor
    pub visitors: Vec<(AstPathId, Box<dyn AstModifier>)>,
    pub hoisted_stmts: Vec<CodeGenerationHoistedStmt>,
    pub early_hoisted_stmts: Vec<CodeGenerationHoistedStmt>,
    pub late_stmts: Vec<CodeGenerationHoistedStmt>,
    pub early_late_stmts: Vec<CodeGenerationHoistedStmt>,
    pub comments: Option<MutableComments>,
}

impl CodeGeneration {
    pub fn empty() -> Self {
        CodeGeneration {
            ..Default::default()
        }
    }

    pub fn new(
        visitors: Vec<(AstPathId, Box<dyn AstModifier>)>,
        hoisted_stmts: Vec<CodeGenerationHoistedStmt>,
        early_hoisted_stmts: Vec<CodeGenerationHoistedStmt>,
        late_stmts: Vec<CodeGenerationHoistedStmt>,
        early_late_stmts: Vec<CodeGenerationHoistedStmt>,
    ) -> Self {
        CodeGeneration {
            visitors,
            hoisted_stmts,
            early_hoisted_stmts,
            late_stmts,
            early_late_stmts,
            ..Default::default()
        }
    }

    pub fn visitors_with_comments(
        visitors: Vec<(AstPathId, Box<dyn AstModifier>)>,
        comments: MutableComments,
    ) -> Self {
        CodeGeneration {
            visitors,
            comments: Some(comments),
            ..Default::default()
        }
    }

    pub fn visitors(visitors: Vec<(AstPathId, Box<dyn AstModifier>)>) -> Self {
        CodeGeneration {
            visitors,
            ..Default::default()
        }
    }

    pub fn hoisted_stmt(key: impl Into<HoistedStmtKey>, stmt: Stmt) -> Self {
        CodeGeneration {
            hoisted_stmts: vec![CodeGenerationHoistedStmt::new(key, stmt)],
            ..Default::default()
        }
    }

    pub fn hoisted_stmts(hoisted_stmts: Vec<CodeGenerationHoistedStmt>) -> Self {
        CodeGeneration {
            hoisted_stmts,
            ..Default::default()
        }
    }
}

/// Identifies a hoisted statement, and what happens when a later statement has the same key.
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub enum HoistedStmtKey {
    /// A fixed name, unique by construction (`__turbopack_esm__`, `import.meta`, …).
    ///
    /// A later statement with the same key is the same statement again, so it is dropped and the
    /// first one is kept.
    Deduplicated(RcStr),
    /// The `const` (or, in older environments, `var`) declarations that read one imported
    /// namespace.
    ///
    /// A later statement with the same key is merged into the first one: one source import is split
    /// into a separate reference per named export, so several statements legitimately declare
    /// different bindings against the same namespace.
    ///
    /// The namespace identifier is derived from the target module's chunk item id, so it names an
    /// actual dependency and is shared by exactly the declarations that should merge.
    MergedValueBindings {
        namespace_ident: RcStr,
        ctxt: Option<SyntaxContext>,
    },
}

impl HoistedStmtKey {
    /// Whether a later statement sharing this key is merged into the one already emitted, rather
    /// than dropped.
    pub fn is_mergeable(&self) -> bool {
        match self {
            HoistedStmtKey::Deduplicated(_) => false,
            HoistedStmtKey::MergedValueBindings { .. } => true,
        }
    }
}

impl From<RcStr> for HoistedStmtKey {
    fn from(name: RcStr) -> Self {
        HoistedStmtKey::Deduplicated(name)
    }
}

#[derive(Clone)]
pub struct CodeGenerationHoistedStmt {
    pub key: HoistedStmtKey,
    pub stmt: Stmt,
}

impl CodeGenerationHoistedStmt {
    pub fn new(key: impl Into<HoistedStmtKey>, stmt: Stmt) -> Self {
        CodeGenerationHoistedStmt {
            key: key.into(),
            stmt,
        }
    }
}

macro_rules! method {
    ($name:ident, $T:ty) => {
        fn $name(&self, _node: &mut $T) {}
    };
}

pub trait AstModifier: Send + Sync {
    method!(visit_mut_prop, Prop);
    method!(visit_mut_simple_assign_target, SimpleAssignTarget);
    method!(visit_mut_expr, Expr);
    method!(visit_mut_member_expr, MemberExpr);
    method!(visit_mut_pat, Pat);
    method!(visit_mut_stmt, Stmt);
    method!(visit_mut_module_decl, ModuleDecl);
    method!(visit_mut_module_item, ModuleItem);
    method!(visit_mut_call_expr, CallExpr);
    method!(visit_mut_lit, Lit);
    method!(visit_mut_str, Str);
    method!(visit_mut_block_stmt, BlockStmt);
    method!(visit_mut_function_body, FunctionBody);
    method!(visit_mut_switch_case, SwitchCase);
    method!(visit_mut_program, Program);
}

pub trait ModifiableAst {
    fn modify(&mut self, modifier: &dyn AstModifier);
}

macro_rules! impl_modify {
    ($visit_mut_name:ident, $T:ty) => {
        impl ModifiableAst for $T {
            fn modify(&mut self, modifier: &dyn AstModifier) {
                modifier.$visit_mut_name(self)
            }
        }
    };
}

impl_modify!(visit_mut_prop, Prop);
impl_modify!(visit_mut_simple_assign_target, SimpleAssignTarget);
impl_modify!(visit_mut_expr, Expr);
impl_modify!(visit_mut_member_expr, MemberExpr);
impl_modify!(visit_mut_pat, Pat);
impl_modify!(visit_mut_stmt, Stmt);
impl_modify!(visit_mut_module_decl, ModuleDecl);
impl_modify!(visit_mut_module_item, ModuleItem);
impl_modify!(visit_mut_call_expr, CallExpr);
impl_modify!(visit_mut_lit, Lit);
impl_modify!(visit_mut_str, Str);
impl_modify!(visit_mut_block_stmt, BlockStmt);
impl_modify!(visit_mut_function_body, FunctionBody);
impl_modify!(visit_mut_switch_case, SwitchCase);
impl_modify!(visit_mut_program, Program);

#[derive(PartialEq, Eq, ValueDebugFormat, NonLocalValue, Hash, Debug, Encode, Decode)]
pub enum CodeGen {
    // Variants larger than 24 bytes are boxed so they don't inflate every `CodeGen`. Each of
    // them is rare (AMD, `module.hot`, CJS `exports` dropping, `import.meta` bindings,
    // compile-time constants), while modules carry many small removals and module items.
    AmdDefineWithDependenciesCodeGen(Box<AmdDefineWithDependenciesCodeGen>),
    CollectReferenceCodeGen(CollectReferenceCodeGen),
    ConstantConditionCodeGen(ConstantConditionCodeGen),
    ConstantValueCodeGen(Box<ConstantValueCodeGen>),
    DynamicExpression(DynamicExpression),
    EsmBindings(EsmBindings),
    EsmModuleItem(EsmModuleItem),
    ExportsInfoBinding(ExportsInfoBinding),
    ExportsInfoRef(ExportsInfoRef),
    CjsExportsDropCodeGen(Box<CjsExportsDropCodeGen>),
    IdentReplacement(IdentReplacement),
    ImportMetaBinding(Box<ImportMetaBinding>),
    ImportMetaRef(ImportMetaRef),
    MemberReplacement(MemberReplacement),
    RemovalCodeGen(RemovalCodeGen),
    CjsRequireAssetReferenceCodeGen(CjsRequireAssetReferenceCodeGen),
    CjsRequireResolveAssetReferenceCodeGen(CjsRequireResolveAssetReferenceCodeGen),
    EsmAsyncAssetReferenceCodeGen(EsmAsyncAssetReferenceCodeGen),
    EsmModuleIdAssetReferenceCodeGen(EsmModuleIdAssetReferenceCodeGen),
    RequireContextAssetReferenceCodeGen(RequireContextAssetReferenceCodeGen),
    UrlAssetReferenceCodeGen(UrlAssetReferenceCodeGen),
    WorkerAssetReferenceCodeGen(WorkerAssetReferenceCodeGen),
    ServiceWorkerAssetReferenceCodeGen(ServiceWorkerAssetReferenceCodeGen),
    ModuleHotReferenceCodeGen(Box<ModuleHotReferenceCodeGen>),
    WorkerGlobalsReplacementCodeGen(WorkerGlobalsReplacementCodeGen),
}

impl CodeGen {
    pub async fn runtime_capabilities(
        &self,
    ) -> Result<crate::runtime_functions::EcmascriptRuntimeCapabilities> {
        match self {
            Self::AmdDefineWithDependenciesCodeGen(v) => v.runtime_capabilities().await,
            Self::CollectReferenceCodeGen(v) => v.runtime_capabilities().await,
            Self::CjsRequireAssetReferenceCodeGen(v) => v.runtime_capabilities().await,
            Self::CjsRequireResolveAssetReferenceCodeGen(v) => v.runtime_capabilities().await,
            Self::EsmAsyncAssetReferenceCodeGen(v) => v.runtime_capabilities().await,
            Self::WorkerAssetReferenceCodeGen(v) => v.runtime_capabilities().await,
            _ => Ok(crate::runtime_functions::EcmascriptRuntimeCapabilities::empty()),
        }
    }

    pub async fn code_generation(
        &self,
        trie: &AstPathTrie,
        ctx: Vc<Box<dyn ChunkingContext>>,
        scope_hoisting_context: ScopeHoistingContext<'_>,
        module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
        exports: ResolvedVc<EcmascriptExports>,
    ) -> Result<CodeGeneration> {
        match self {
            Self::AmdDefineWithDependenciesCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::ConstantConditionCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::CollectReferenceCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::ConstantValueCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::DynamicExpression(v) => v.code_generation(trie, ctx).await,
            Self::EsmBindings(v) => {
                v.code_generation(trie, ctx, scope_hoisting_context, module)
                    .await
            }
            Self::EsmModuleItem(v) => v.code_generation(trie, ctx).await,
            Self::ExportsInfoBinding(v) => v.code_generation(trie, ctx, module, exports).await,
            Self::ExportsInfoRef(v) => v.code_generation(trie, ctx).await,
            Self::CjsExportsDropCodeGen(v) => v.code_generation(trie, ctx, module, exports).await,
            Self::IdentReplacement(v) => v.code_generation(trie, ctx).await,
            Self::ImportMetaBinding(v) => v.code_generation(trie, ctx).await,
            Self::ImportMetaRef(v) => v.code_generation(trie, ctx).await,
            Self::MemberReplacement(v) => v.code_generation(trie, ctx).await,
            Self::RemovalCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::CjsRequireAssetReferenceCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::CjsRequireResolveAssetReferenceCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::EsmAsyncAssetReferenceCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::EsmModuleIdAssetReferenceCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::RequireContextAssetReferenceCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::UrlAssetReferenceCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::WorkerAssetReferenceCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::ServiceWorkerAssetReferenceCodeGen(v) => v.code_generation(trie, ctx).await,
            Self::ModuleHotReferenceCodeGen(v) => {
                v.code_generation(trie, ctx, scope_hoisting_context).await
            }
            Self::WorkerGlobalsReplacementCodeGen(v) => v.code_generation(trie, ctx).await,
        }
    }
}

/// The code generations for a module, together with the trie their [`AstPathId`]s index into.
///
/// The trie is shared by every code generation here, so it is stored once alongside them
/// rather than being cloned into each one.
#[turbo_tasks::value(shared)]
pub struct CodeGens {
    pub code_gens: Box<[CodeGen]>,
    pub ast_paths: AstPathTrie,
}

#[turbo_tasks::value_impl]
impl CodeGens {
    #[turbo_tasks::function]
    pub fn empty() -> Vc<Self> {
        CodeGens {
            code_gens: Box::default(),
            ast_paths: AstPathTrie::default(),
        }
        .cell()
    }
}

pub trait IntoCodeGenReference {
    fn into_reference(self) -> ResolvedVc<Box<dyn ModuleReference>>;
    fn into_code_gen_reference(
        self,
        trie: &AstPathTrieBuilder,
        path: AstPathId,
    ) -> (ResolvedVc<Box<dyn ModuleReference>>, CodeGen);
}

/// The prefix of `path` up to (excluding) its innermost element matching `f`.
///
/// Returns the whole path when nothing matches.
pub fn path_to(
    trie: &AstPathTrie,
    path: AstPathId,
    f: impl FnMut(&AstParentKind) -> bool,
) -> AstPathId {
    // Everything from the innermost match down is dropped; with no match the path is used
    // as-is.
    trie.find_last(path, f)
        .map_or(path, |found| trie.parent_or_root(found))
}

/// Creates a single-method visitor that will visit the AST nodes matching the
/// provided path.
///
/// If you pass in `exact`, the visitor will only visit the nodes that match the
/// path exactly. Otherwise, the visitor will visit the closest matching parent
/// node in the path.
///
/// Refer to the [swc_core::ecma::visit::VisitMut] trait for a list of all
/// possible visit methods.
#[macro_export]
macro_rules! create_visitor {
    // `exact` means the path already points at the node to modify, so unlike the arm below
    // it needs no trie to find an enclosing node.
    (exact, $trie:expr, $ast_path:expr, $name:ident, |$arg:ident: &mut $ty:ident| $b:block) => {
        $crate::create_visitor!(__ $ast_path, $name, |$arg: &mut $ty| $b)
    };
    ($trie:expr, $ast_path:expr, $name:ident, |$arg:ident: &mut $ty:ident| $b:block) => {
        $crate::create_visitor!(__ $crate::code_gen::path_to($trie, $ast_path, |n| {
            matches!(n, swc_core::ecma::visit::AstParentKind::$ty(_))
        }), $name, |$arg: &mut $ty| $b)
    };
    (__ $ast_path:expr, $name:ident, |$arg:ident: &mut $ty:ident| $b:block) => {{
        struct Visitor<T: Fn(&mut swc_core::ecma::ast::$ty) + Send + Sync> {
            $name: T,
        }

        impl<T: Fn(&mut swc_core::ecma::ast::$ty) + Send + Sync> $crate::code_gen::AstModifier
            for Visitor<T>
        {
            fn $name(&self, $arg: &mut swc_core::ecma::ast::$ty) {
                (self.$name)($arg);
            }
        }

        {
            #[cfg(debug_assertions)]
            if $ast_path.is_root() {
                unreachable!("if the path is empty, the visitor should be a root visitor");
            }

            (
                $ast_path,
                Box::new(Visitor {
                    $name: move |$arg: &mut swc_core::ecma::ast::$ty| $b,
                }) as Box<dyn $crate::code_gen::AstModifier>,
            )
        }
    }};
}

#[cfg(test)]
mod tests {
    use super::CodeGen;

    // The size depends on pointer width, so only check it where it was measured.
    #[cfg(target_pointer_width = "64")]
    #[test]
    fn code_gen_stays_small() {
        // Modules hold many `CodeGen`s, so keep large variants boxed.
        assert!(size_of::<CodeGen>() <= 32, "{}", size_of::<CodeGen>());
    }
}
