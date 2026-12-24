use std::fmt::Write;

use anyhow::{Context, Result};
use lightningcss::css_modules::CssModuleReference;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{OrderedAutoMap, ResolvedVc, Vc};
use turbo_tasks_fs::{File, FileContent, FileSystemPath};
use turbopack_core::{
    asset::AssetContent,
    chunk::{AsyncModuleInfo, ChunkableModule, ChunkingContext},
    context::{AssetContext, ProcessResult},
    emitted_output::source_output_assets,
    ident::AssetIdent,
    module::{Module, ModuleSideEffects},
    module_graph::ModuleGraph,
    output::OutputAssetsWithReferenced,
    reference::ModuleReferences,
    reference_type::{CssReferenceSubType, ReferenceType},
    resolve::{origin::ResolveOrigin, parse::Request},
    source::{OptionSource, Source},
    virtual_source::VirtualSource,
};
use turbopack_ecmascript::{
    chunk::{
        EcmascriptChunkItemContent, EcmascriptChunkItemOptions, EcmascriptChunkPlaceable,
        EcmascriptExports, ecmascript_chunk_item,
    },
    references::{
        composed_class_names::{
            CSS_MODULE_CLASSES_REQUEST, ComposedClassNames, ComposedClassNamesMap,
        },
        esm::EsmExports,
    },
    runtime_functions::TURBOPACK_ESM,
    utils::StringifyJs,
};

use crate::{
    module_composes::css_module_flattened_classes,
    process::{CssWithPlaceholderResult, ProcessCss},
    references::{compose::CssModuleComposeReference, internal::InternalCssAssetReference},
};

/// A [CSS Module, as in `.module.css`][spec]. For a global CSS module, see [`CssModule`].
///
/// It holds the stylesheet and the `composes` references, and knows the class names of the module
/// (see [`ComposedClassNames`]). Its JavaScript exports live in a generated facade module (see
/// [`css_module_facade_source`]), a regular ECMAScript module that can be merged into its
/// importers. `composes` references reach this module directly, all other imports the facade.
///
/// [spec]: https://github.com/css-modules/css-modules
/// [`CssModule`]: crate::CssModule
#[turbo_tasks::value]
#[derive(Clone)]
pub struct EcmascriptCssModule {
    pub source: ResolvedVc<Box<dyn Source>>,
    pub asset_context: ResolvedVc<Box<dyn AssetContext>>,
    /// The path of `source`, precomputed so that `ResolveOrigin::origin_path` is synchronous.
    origin_path: FileSystemPath,
}

#[turbo_tasks::value_impl]
impl EcmascriptCssModule {
    #[turbo_tasks::function]
    pub async fn new(
        source: ResolvedVc<Box<dyn Source>>,
        asset_context: ResolvedVc<Box<dyn AssetContext>>,
    ) -> Result<Vc<Self>> {
        Ok(Self::cell(EcmascriptCssModule {
            origin_path: source.ident().await?.path.clone(),
            source,
            asset_context,
        }))
    }
}

#[turbo_tasks::value_impl]
impl Module for EcmascriptCssModule {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        Ok(self
            .source
            .ident()
            .owned()
            .await?
            .with_modifier(rcstr!("css module"))
            .with_layer(self.asset_context.into_trait_ref().await?.layer())
            .into_vc())
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<OptionSource> {
        Vc::cell(Some(self.source))
    }

    #[turbo_tasks::function]
    async fn references(self: Vc<Self>) -> Result<Vc<ModuleReferences>> {
        // The inner reference must come last so it is loaded as the last in the
        // resulting css. @import or composes references must be loaded first so
        // that the css style rules in them are overridable from the local css.

        // This affects the order in which the resulting CSS chunks will be loaded:
        // 1. @import or composes references are loaded first
        // 2. The local CSS is loaded last

        let references = self
            .module_references()
            .await?
            .iter()
            .copied()
            .chain(
                match *self
                    .inner(ReferenceType::Css(CssReferenceSubType::Inner))
                    .try_into_module()
                    .await?
                {
                    Some(inner) => Some(
                        InternalCssAssetReference::new(*inner)
                            .to_resolved()
                            .await
                            .map(ResolvedVc::upcast)?,
                    ),
                    None => None,
                },
            )
            .collect();

        Ok(Vc::cell(references))
    }

    #[turbo_tasks::function]
    fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
        // modules can still effect global styles using `:root` selectors and other similar features
        // We could do better with some static analysis if we want
        ModuleSideEffects::SideEffectful.cell()
    }
}

/// A CSS class that is exported from a CSS module.
///
/// See [`ModuleCssClasses`] for more information.
#[turbo_tasks::value]
#[derive(Debug, Clone)]
pub(crate) enum ModuleCssClass {
    Local {
        name: String,
    },
    Global {
        name: String,
    },
    Import {
        original: String,
        from: ResolvedVc<CssModuleComposeReference>,
    },
}

/// A map of CSS classes exported from a CSS module.
///
/// ## Example
///
/// ```css
/// :global(.class1) {
///    color: red;
/// }
///
/// .class2 {
///   color: blue;
/// }
///
/// .class3 {
///   composes: class4 from "./other.module.css";
/// }
/// ```
///
/// The above CSS module would have the following exports:
/// 1. class1: [Global("exported_class1")]
/// 2. class2: [Local("exported_class2")]
/// 3. class3: [Local("exported_class3), Import("class4", "./other.module.css")]
///
/// The first entry of every export is its own class name, the following entries are the classes it
/// composes directly. They are expanded transitively by [`css_module_flattened_classes`].
///
/// [`css_module_flattened_classes`]: crate::module_composes::css_module_flattened_classes
#[turbo_tasks::value(transparent)]
#[derive(Debug, Clone)]
pub(crate) struct ModuleCssClasses(OrderedAutoMap<String, Vec<ModuleCssClass>>);

#[turbo_tasks::value_impl]
impl EcmascriptCssModule {
    #[turbo_tasks::function]
    pub fn inner(&self, ty: ReferenceType) -> Vc<ProcessResult> {
        self.asset_context.process(*self.source, ty)
    }

    #[turbo_tasks::function]
    pub(crate) async fn classes(self: Vc<Self>) -> Result<Vc<ModuleCssClasses>> {
        let inner = self
            .inner(ReferenceType::Css(CssReferenceSubType::Analyze))
            .module();

        let inner = ResolvedVc::try_sidecast::<Box<dyn ProcessCss>>(inner.to_resolved().await?)
            .context("inner asset should be CSS processable")?;

        let result = inner.get_css_with_placeholder().await?;
        let mut classes = OrderedAutoMap::default();

        // TODO(alexkirsz) Should we report an error on parse error here?
        if let CssWithPlaceholderResult::Ok {
            exports: Some(exports),
            ..
        } = &*result
        {
            for (class_name, export_class_names) in exports {
                let mut export = Vec::default();

                export.push(ModuleCssClass::Local {
                    name: export_class_names.name.clone(),
                });

                for export_class_name in &export_class_names.composes {
                    export.push(match export_class_name {
                        CssModuleReference::Dependency { specifier, name } => {
                            ModuleCssClass::Import {
                                original: name.to_string(),
                                from: CssModuleComposeReference::new(
                                    Vc::upcast(self),
                                    Request::parse(RcStr::from(specifier.clone()).into()),
                                )
                                .to_resolved()
                                .await?,
                            }
                        }
                        CssModuleReference::Local { name } => ModuleCssClass::Local {
                            name: name.to_string(),
                        },
                        CssModuleReference::Global { name } => ModuleCssClass::Global {
                            name: name.to_string(),
                        },
                    })
                }

                classes.insert(class_name.to_string(), export);
            }
        }

        Ok(Vc::cell(classes))
    }

    #[turbo_tasks::function]
    async fn module_references(self: Vc<Self>) -> Result<Vc<ModuleReferences>> {
        let mut references = vec![];

        for (_, class_names) in &*self.classes().await? {
            for class_name in class_names {
                match class_name {
                    ModuleCssClass::Import { from, .. } => {
                        references.push(ResolvedVc::upcast(*from));
                    }
                    ModuleCssClass::Local { .. } | ModuleCssClass::Global { .. } => {}
                }
            }
        }

        Ok(Vc::cell(references))
    }
}

#[turbo_tasks::value_impl]
impl ChunkableModule for EcmascriptCssModule {
    #[turbo_tasks::function]
    fn as_chunk_item(
        self: ResolvedVc<Self>,
        module_graph: ResolvedVc<ModuleGraph>,
        chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    ) -> Vc<Box<dyn turbopack_core::chunk::ChunkItem>> {
        ecmascript_chunk_item(ResolvedVc::upcast(self), module_graph, chunking_context)
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkPlaceable for EcmascriptCssModule {
    #[turbo_tasks::function]
    fn get_exports(&self) -> Vc<EcmascriptExports> {
        // The exports are in the generated facade, which imports this module for its side effects.
        EcmascriptExports::EsmExports(
            EsmExports {
                exports: Default::default(),
                star_exports: vec![],
                mangle_export_names: false,
            }
            .resolved_cell(),
        )
        .cell()
    }

    #[turbo_tasks::function]
    async fn chunk_item_content(
        self: Vc<Self>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
        _async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>> {
        Ok(EcmascriptChunkItemContent {
            inner_code: format!("{TURBOPACK_ESM}([]);\n").into(),
            options: EcmascriptChunkItemOptions {
                supports_arrow_functions: *chunking_context
                    .environment()
                    .runtime_versions()
                    .supports_arrow_functions()
                    .await?,
                ..Default::default()
            },
            ..Default::default()
        }
        .cell())
    }

    #[turbo_tasks::function]
    async fn chunk_item_output_assets(
        self: Vc<Self>,
        _chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
    ) -> Result<Vc<OutputAssetsWithReferenced>> {
        let source = self
            .inner(ReferenceType::Css(CssReferenceSubType::Analyze))
            .module()
            .source()
            .await?
            .context("inner CSS module should have a source")?;
        Ok(source_output_assets(*source))
    }
}

#[turbo_tasks::value_impl]
impl ComposedClassNames for EcmascriptCssModule {
    #[turbo_tasks::function]
    async fn has_class(self: Vc<Self>, name: RcStr) -> Result<Vc<bool>> {
        Ok(Vc::cell(self.classes().await?.contains_key(name.as_str())))
    }

    #[turbo_tasks::function]
    async fn composed_class_names(
        self: Vc<Self>,
        module_graph: Vc<ModuleGraph>,
    ) -> Result<Vc<ComposedClassNamesMap>> {
        let classes = css_module_flattened_classes(self, module_graph).await?;
        Ok(ComposedClassNamesMap(
            classes
                .0
                .iter()
                .map(|(name, class_names)| {
                    (
                        RcStr::from(name.as_str()),
                        RcStr::from(class_names.join(" ")),
                    )
                })
                .collect(),
        )
        .cell())
    }
}

/// `default` and `__esModule` classes are only in the default export (the object of all classes):
/// as named exports they would replace the default export or change how it is imported.
fn is_named_export(class_name: &str) -> bool {
    class_name != "default" && class_name != "__esModule"
}

/// The source of the generated JavaScript of a CSS module, its "facade", for example:
///
/// ```js
/// import "__turbopack_css_module_classes__";
/// const __turbopack_css_class_0__ = /*#__PURE__*/ __turbopack_composes__("base");
/// export { __turbopack_css_class_0__ as "base" };
/// export default {
///   ["base"]: __turbopack_css_class_0__,
/// };
/// ```
///
/// The import is the CSS module itself, as an inner asset: it holds the stylesheet and the
/// `composes` references, and provides the class names. Code generation replaces every
/// `__turbopack_composes__` call with the class names of that class, including its transitive
/// `composes`. The source only depends on the module's own classes, not on other modules.
#[turbo_tasks::function]
pub async fn css_module_facade_source(
    css_module: ResolvedVc<EcmascriptCssModule>,
) -> Result<Vc<Box<dyn Source>>> {
    let classes = css_module.classes().await?;
    let mut code = format!("import {};\n", StringifyJs(CSS_MODULE_CLASSES_REQUEST));
    let mut default_entries = String::new();
    for (index, name) in classes.keys().enumerate() {
        let local = format!("__turbopack_css_class_{index}__");
        writeln!(
            code,
            "const {local} = /*#__PURE__*/ __turbopack_composes__({});",
            StringifyJs(name)
        )?;
        if is_named_export(name) {
            writeln!(code, "export {{ {local} as {} }};", StringifyJs(name))?;
        }
        // Computed keys, because a plain `__proto__` key is a prototype setter, which would drop a
        // `.__proto__` class.
        writeln!(default_entries, "  [{}]: {local},", StringifyJs(name))?;
    }
    writeln!(code, "export default {{\n{default_entries}}};")?;
    let ident = css_module
        .await?
        .source
        .ident()
        .owned()
        .await?
        .with_modifier(rcstr!("css module facade"))
        .into_vc();
    Ok(Vc::upcast(VirtualSource::new_with_ident(
        ident,
        AssetContent::file(FileContent::Content(File::from(code)).cell()),
    )))
}

#[turbo_tasks::value_impl]
impl ResolveOrigin for EcmascriptCssModule {
    fn origin_path(&self) -> FileSystemPath {
        self.origin_path.clone()
    }

    fn asset_context(&self) -> ResolvedVc<Box<dyn AssetContext>> {
        self.asset_context
    }
}
