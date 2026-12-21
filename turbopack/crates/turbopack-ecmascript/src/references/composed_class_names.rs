//! `__turbopack_composes__(name)` in the generated JavaScript of a CSS module: replaced during code
//! generation with the class names of the export `name`, including its transitive `composes`.
//!
//! The class names depend on other CSS modules (through `composes`), so they are only known with a
//! module graph. They are resolved during code generation, with the module graph of the chunk
//! item, which is only passed to the modules that need it (see
//! [`crate::module_content_options_with_graph`]).

use anyhow::{Context, Result, bail};
use bincode::{Decode, Encode};
use swc_core::{
    common::DUMMY_SP,
    ecma::ast::{Expr, Lit, Str},
};
use turbo_frozenmap::FrozenMap;
use turbo_rcstr::RcStr;
use turbo_tasks::{NonLocalValue, ResolvedVc, ValueToString, Vc, debug::ValueDebugFormat};
use turbopack_core::{module::Module, module_graph::ModuleGraph};

use crate::{
    ast_path_trie::{AstPathId, AstPathTrie},
    chunk::EcmascriptChunkPlaceable,
    code_gen::{CodeGen, CodeGeneration},
    create_visitor,
};

/// The request under which the generated JavaScript of a CSS module finds the module that provides
/// its class names, as an inner asset. `__turbopack_composes__` is only recognized in modules with
/// this inner asset.
pub const CSS_MODULE_CLASSES_REQUEST: &str = "__turbopack_css_module_classes__";

/// The class names of every export, space separated, keyed by export name.
#[turbo_tasks::value(transparent)]
pub struct ComposedClassNamesMap(pub FrozenMap<RcStr, RcStr>);

/// A module that knows the class names of its exports, including their transitive `composes`.
#[turbo_tasks::value_trait]
pub trait ComposedClassNames {
    /// Whether the module has a class (an export) named `name`. Doesn't need a module graph.
    #[turbo_tasks::function]
    fn has_class(self: Vc<Self>, name: RcStr) -> Vc<bool>;

    #[turbo_tasks::function]
    fn composed_class_names(
        self: Vc<Self>,
        module_graph: Vc<ModuleGraph>,
    ) -> Vc<ComposedClassNamesMap>;
}

/// The module providing the class names to `__turbopack_composes__`, if `inner_assets` (of the
/// module being analyzed) has one. Only then is `__turbopack_composes__` special.
pub fn composed_class_names_provider(
    inner_assets: Option<&FrozenMap<RcStr, ResolvedVc<Box<dyn Module>>>>,
) -> Option<ResolvedVc<Box<dyn ComposedClassNames>>> {
    inner_assets
        .and_then(|assets| assets.get(CSS_MODULE_CLASSES_REQUEST))
        .and_then(|module| ResolvedVc::try_sidecast::<Box<dyn ComposedClassNames>>(*module))
}

#[derive(PartialEq, Eq, ValueDebugFormat, NonLocalValue, Hash, Debug, Encode, Decode)]
pub struct ComposedClassNameCodeGen {
    class_names: ResolvedVc<Box<dyn ComposedClassNames>>,
    name: RcStr,
    path: AstPathId,
}

impl ComposedClassNameCodeGen {
    pub fn new(
        class_names: ResolvedVc<Box<dyn ComposedClassNames>>,
        name: RcStr,
        path: AstPathId,
    ) -> Self {
        Self {
            class_names,
            name,
            path,
        }
    }

    pub async fn code_generation(
        &self,
        trie: &AstPathTrie,
        module_graph: Option<Vc<ModuleGraph>>,
        module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    ) -> Result<CodeGeneration> {
        let Some(module_graph) = module_graph else {
            bail!(
                "__turbopack_composes__({:?}) in {} needs the module graph of its chunk item, but \
                 none was provided",
                self.name,
                module.ident().to_string().await?
            );
        };
        let class_names = self.class_names.composed_class_names(module_graph).await?;
        let value = class_names
            .get(&self.name)
            .with_context(|| {
                format!(
                    "__turbopack_composes__({:?}): the CSS module has no such class",
                    self.name
                )
            })?
            .clone();
        let visitor = create_visitor!(trie, self.path, visit_mut_expr, |expr: &mut Expr| {
            *expr = Expr::Lit(Lit::Str(Str {
                span: DUMMY_SP,
                value: value.as_str().into(),
                raw: None,
            }));
        });
        Ok(CodeGeneration::visitors(vec![visitor]))
    }
}

impl From<ComposedClassNameCodeGen> for CodeGen {
    fn from(val: ComposedClassNameCodeGen) -> Self {
        CodeGen::ComposedClassNameCodeGen(val)
    }
}
