use rustc_hash::FxHashMap;
use swc_core::{
    atoms::Atom,
    common::{BytePos, Mark},
    ecma::{ast::*, visit::VisitWithAstPath},
};
use turbo_rcstr::RcStr;
use turbopack_core::resolve::ExportUsage;

pub use crate::analyzer::graph::{
    effects::{ConditionalKind, Effect, EffectArg, EffectsBlock, ValueUsage},
    eval_context::EvalContext,
    namespace_access::NamespaceAccess,
};
use crate::{
    AnalyzeMode, SpecifiedModuleType,
    analyzer::{
        Bump, JsValue,
        graph::visitor::Analyzer,
        imports::{ThisUsage, function_this_usage, value_this_usage},
    },
    ast_path_trie::AstPathTrieBuilder,
    chunk::CjsStaticExports,
    code_gen::CodeGen,
    utils::unparen,
};

mod effects;
mod eval_context;
pub(crate) mod namespace_access;
pub(crate) mod visitor;

#[derive(Debug)]
pub struct VarGraph<'a> {
    pub values: FxHashMap<Id, JsValue<'a>>,

    /// Map [`JsValue::FreeVar`] names to their [`Id`] to facilitate lookups into [`Self::values`].
    ///
    /// Doesn't necessarily contain every [`FreeVar`][JsValue::FreeVar], just those who have
    /// non-trivial values.
    pub free_var_ids: FxHashMap<Atom, Id>,

    pub effects: Vec<Effect<'a>>,
    // Some unconditional codegens, usually for ESM items.
    pub code_gens: Vec<CodeGen>,
    /// Interns the AST paths used by `code_gens`. Effect processing keeps interning into
    /// this same trie, so every path for the module ends up sharing one arena.
    pub ast_paths: AstPathTrieBuilder,

    /// [`ExportUsage`] per `require("…")` call, keyed by call position; absent
    /// calls fall back to `ExportUsage::All`.
    pub require_usage: FxHashMap<BytePos, ExportUsage>,

    /// Present when the module is a statically-analyzable CommonJS module (no
    /// dynamic exports); carries its named exports for scope hoisting.
    pub cjs_static_exports: Option<CjsStaticExports>,

    /// Present when the module is a statically-analyzable CommonJS module: what each live
    /// recognized export write assigns, in source order. A name can appear more than once.
    /// Computed whether or not CommonJS tree-shaking or scope hoisting is enabled.
    pub(crate) cjs_export_this_values: Option<Vec<(RcStr, CjsExportThisValue)>>,

    /// `true` when the module contains a direct `eval(...)` call (a call to the unshadowed
    /// global `eval`). A direct eval can access bindings in its lexical scope by name, so the
    /// module must not be merged with others (merging may rename those bindings).
    pub has_direct_eval: bool,
}

impl<'a> VarGraph<'a> {
    pub fn normalize(&mut self, arena: &'a Bump) {
        for value in self.values.values_mut() {
            value.normalize(arena);
        }
        for effect in self.effects.iter_mut() {
            effect.normalize(arena);
        }
    }
}

/// What a recognized CommonJS export write assigns, as far as whether calling the export can
/// observe `this` goes.
#[derive(Debug, Clone)]
pub(crate) enum CjsExportThisValue {
    /// Answered from the value itself, see [`value_this_usage`].
    Known(ThisUsage),
    /// A module-scope binding, answered by
    /// [`ImportMap::binding_maybe_uses_this`](crate::analyzer::ImportMap::binding_maybe_uses_this)
    /// once the whole module has been seen.
    Binding(Id),
}

impl CjsExportThisValue {
    /// The value of `exports.NAME = value`.
    pub(crate) fn of_value(value: &Expr, unresolved_mark: Mark) -> Self {
        match unparen(value) {
            Expr::Ident(ident) => CjsExportThisValue::Binding(ident.to_id()),
            value => CjsExportThisValue::Known(value_this_usage(value, unresolved_mark)),
        }
    }

    /// The value of a property of `module.exports = { … }`.
    pub(crate) fn of_prop(prop: &Prop, unresolved_mark: Mark) -> Self {
        match prop {
            Prop::KeyValue(kv) => Self::of_value(&kv.value, unresolved_mark),
            Prop::Shorthand(ident) => CjsExportThisValue::Binding(ident.to_id()),
            Prop::Method(method) => {
                CjsExportThisValue::Known(function_this_usage(&method.function, unresolved_mark))
            }
            // An accessor's value is whatever it returns, which this analysis does not follow.
            Prop::Getter(_) | Prop::Setter(_) | Prop::Assign(_) => {
                CjsExportThisValue::Known(ThisUsage::MaybeUsingThis)
            }
        }
    }
}

pub fn create_graph<'a>(
    arena: &'a Bump,
    m: &Program,
    eval_context: &EvalContext,
    analyze_mode: AnalyzeMode,
    specified_module_type: SpecifiedModuleType,
    cjs_tree_shaking: bool,
    cjs_scope_hoisting: bool,
) -> VarGraph<'a> {
    let mut analyzer = Analyzer {
        arena,
        analyze_mode,
        data: VarGraph {
            values: Default::default(),
            free_var_ids: Default::default(),
            effects: Default::default(),
            code_gens: Default::default(),
            ast_paths: Default::default(),
            require_usage: Default::default(),
            cjs_static_exports: Default::default(),
            cjs_export_this_values: Default::default(),
            has_direct_eval: false,
        },
        eval_context,
        state: Default::default(),
        effects: Default::default(),
        hoisted_effects: Default::default(),
        code_gens: Default::default(),
        ast_paths: Default::default(),
        // CJS tree-shaking and CJS scope hoisting both consume the static export analysis.
        emit_cjs_static_exports: cjs_tree_shaking || cjs_scope_hoisting,
    };

    // CommonJS export recognition runs for every CommonJS module that emits code. Besides
    // CJS tree-shaking and scope hoisting (see `emit_cjs_static_exports`), it tells calls of an
    // imported export whether the export can observe `this`.
    if analyze_mode.is_codegen && eval_context.is_cjs(specified_module_type) {
        analyzer.enable_cjs_exports();
    }

    if cjs_tree_shaking && analyze_mode.is_codegen {
        analyzer.enable_require_usage(&eval_context.imports);
    }

    m.visit_with_ast_path(&mut analyzer, &mut Default::default());

    let mut graph = analyzer.data;
    graph.normalize(arena);

    graph
}
