use anyhow::Result;
use indoc::formatdoc;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, Vc};
use turbo_tasks_fs::FileSystemPath;
use turbopack_core::{
    chunk::{AsyncModuleInfo, ChunkableModule, ChunkingContext, ModuleChunkItemIdExt},
    ident::AssetIdent,
    module::{Module, ModuleSideEffects},
    module_graph::ModuleGraph,
    reference::{ModuleReference, ModuleReferences, SingleChunkableModuleReference},
    resolve::ExportUsage,
    source::OptionSource,
};
use turbopack_ecmascript::{
    chunk::{
        EcmascriptChunkItemContent, EcmascriptChunkPlaceable, EcmascriptExports,
        ecmascript_chunk_item,
    },
    references::esm::EsmExports,
    runtime_functions::{TURBOPACK_EXPORT_NAMESPACE, TURBOPACK_IMPORT},
    utils::StringifyJs,
};

#[turbo_tasks::value(shared)]
pub struct NextServerComponentModule {
    pub module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    /// The original source path before any transformations (e.g., page.mdx before it becomes
    /// page.mdx.tsx). This is used to generate consistent manifest keys that match what the
    /// LoaderTree stores.
    source_path: FileSystemPath,
}

#[turbo_tasks::value_impl]
impl NextServerComponentModule {
    #[turbo_tasks::function]
    pub fn new(
        module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
        source_path: FileSystemPath,
    ) -> Vc<Self> {
        NextServerComponentModule {
            module,
            source_path,
        }
        .cell()
    }

    /// Returns the original source path (before transformations like MDX -> MDX.tsx).
    /// Use this for manifest key generation to match the LoaderTree paths.
    #[turbo_tasks::function]
    pub fn source_path(&self) -> Vc<FileSystemPath> {
        self.source_path.clone().cell()
    }

    /// Returns the transformed module path (e.g., page.mdx.tsx for MDX files).
    /// This is the path of the actual compiled module.
    #[turbo_tasks::function]
    pub async fn server_path(&self) -> Result<Vc<FileSystemPath>> {
        Ok(self.module.ident().await?.path.clone().cell())
    }
}

static NEXT_JS_SERVER_COMPONENT: RcStr = rcstr!("Next.js Server Component");

impl NextServerComponentModule {
    fn module_reference(&self) -> Vc<Box<dyn ModuleReference>> {
        Vc::upcast(SingleChunkableModuleReference::new(
            Vc::upcast(*self.module),
            NEXT_JS_SERVER_COMPONENT.clone(),
            ExportUsage::passthrough(true),
        ))
    }
}

#[turbo_tasks::value_impl]
impl Module for NextServerComponentModule {
    #[turbo_tasks::function]
    async fn ident(&self) -> Result<Vc<AssetIdent>> {
        Ok(self
            .module
            .ident()
            .owned()
            .await?
            .with_modifier(NEXT_JS_SERVER_COMPONENT.clone())
            .into_vc())
    }

    #[turbo_tasks::function]
    fn source(&self) -> Vc<OptionSource> {
        Vc::cell(None)
    }

    #[turbo_tasks::function]
    async fn references(&self) -> Result<Vc<ModuleReferences>> {
        Ok(Vc::cell(vec![self.module_reference().to_resolved().await?]))
    }

    #[turbo_tasks::function]
    fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
        // This just exports another import
        ModuleSideEffects::ModuleEvaluationIsSideEffectFree.cell()
    }
}

#[turbo_tasks::value_impl]
impl ChunkableModule for NextServerComponentModule {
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
impl EcmascriptChunkPlaceable for NextServerComponentModule {
    #[turbo_tasks::function]
    fn runtime_capabilities(
        &self,
    ) -> Vc<turbopack_ecmascript::runtime_functions::EcmascriptRuntimeCapabilities> {
        turbopack_ecmascript::runtime_functions::EcmascriptRuntimeCapabilities::empty().cell()
    }

    #[turbo_tasks::function]
    fn get_exports(&self) -> Vc<EcmascriptExports> {
        let module_reference = self.module_reference();
        EsmExports::reexport_including_default(module_reference)
    }

    #[turbo_tasks::function]
    async fn chunk_item_content(
        &self,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        _module_graph: Vc<ModuleGraph>,
        _async_module_info: Option<Vc<AsyncModuleInfo>>,
        _estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>> {
        let module_id = self.module.chunk_item_id(chunking_context).await?;
        Ok(EcmascriptChunkItemContent {
            inner_code: formatdoc!(
                r#"
                    {TURBOPACK_EXPORT_NAMESPACE}({TURBOPACK_IMPORT}({}));
                "#,
                StringifyJs(&module_id),
            )
            .into(),
            ..Default::default()
        }
        .cell())
    }
}
