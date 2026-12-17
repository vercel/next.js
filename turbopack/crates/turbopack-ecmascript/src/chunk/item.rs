use std::io::Write;

use anyhow::{Result, bail};
use bincode::{Decode, Encode};
use smallvec::SmallVec;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    NonLocalValue, PrettyPrintError, ReadRef, ResolvedVc, Upcast, ValueToString, Vc,
};
use turbo_tasks_fs::{FileSystemPath, rope::Rope};
use turbopack_core::{
    chunk::{
        AsyncModuleInfo, ChunkItem, ChunkItemWithAsyncModuleInfo, ChunkType, ChunkingContext,
        ChunkingContextExt, ModuleId, SourceMapSourceType,
    },
    code_builder::{Code, CodeBuilder, CodeCells},
    ident::AssetIdent,
    issue::{IssueExt, IssueSeverity, StyledString, code_gen::CodeGenerationIssue},
    module::Module,
    module_graph::ModuleGraph,
    output::OutputAssetsReference,
    source_map::{
        SourceMapGenerationOptions, SourceMaps,
        structured::SplitSourceMap,
        utils::{absolute_fileify_source_map, relative_fileify_source_map},
    },
};

use crate::{
    EcmascriptModuleContent,
    chunk::{
        chunk_type::EcmascriptChunkType, minified_module_factory,
        placeable::EcmascriptChunkPlaceable,
    },
    emit_options::ChunkItemMinifyOptions,
    references::async_module::{AsyncModuleOptions, OptionAsyncModuleOptions},
    runtime_functions::TURBOPACK_ASYNC_MODULE,
    utils::StringifyJs,
};

#[turbo_tasks::task_input]
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default, Encode, Decode)]
pub enum RewriteSourcePath {
    AbsoluteFilePath(FileSystemPath),
    RelativeFilePath(FileSystemPath, RcStr),
    #[default]
    None,
}

// Note we don't want to persist this as `module_factory_with_code_generation_issue` is already
// persisted and we want to avoid duplicating it.
#[turbo_tasks::value(shared, serialization = "skip")]
#[derive(Default, Clone)]
pub struct EcmascriptChunkItemContent {
    pub inner_code: Rope,
    /// The module's source maps (every generated variant). The factory rewrites each one's
    /// `sources` and references the rest of it, see [`SplitSourceMap`].
    pub source_maps: SourceMaps<SplitSourceMap>,
    pub additional_ids: SmallVec<[ModuleId; 1]>,
    pub options: EcmascriptChunkItemOptions,
    pub rewrite_source_path: RewriteSourcePath,
    pub placeholder_for_future_extensions: (),
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkItemContent {
    #[turbo_tasks::function]
    pub async fn new(
        content: Vc<EcmascriptModuleContent>,
        chunking_context: Vc<Box<dyn ChunkingContext>>,
        async_module_options: Vc<OptionAsyncModuleOptions>,
    ) -> Result<Vc<Self>> {
        let supports_arrow_functions = *chunking_context
            .environment()
            .runtime_versions()
            .supports_arrow_functions()
            .await?;
        let externals = *chunking_context
            .environment()
            .supports_commonjs_externals()
            .await?;

        let content = content.await?;
        let async_module = async_module_options.owned().await?;
        let strict = content.strict;

        Ok(EcmascriptChunkItemContent {
            rewrite_source_path: match *chunking_context.source_map_source_type().await? {
                SourceMapSourceType::AbsoluteFileUri => {
                    RewriteSourcePath::AbsoluteFilePath(chunking_context.root_path().owned().await?)
                }
                SourceMapSourceType::RelativeUri => RewriteSourcePath::RelativeFilePath(
                    chunking_context.root_path().owned().await?,
                    chunking_context
                        .relative_path_from_chunk_root_to_project_root()
                        .owned()
                        .await?,
                ),
                SourceMapSourceType::TurbopackUri => RewriteSourcePath::None,
            },
            inner_code: content.inner_code.clone(),
            source_maps: content.source_maps.clone(),
            additional_ids: content.additional_ids.clone(),
            options: if content.is_esm {
                EcmascriptChunkItemOptions {
                    strict: true,
                    externals,
                    async_module,
                    supports_arrow_functions,
                    ..Default::default()
                }
            } else {
                if async_module.is_some() {
                    bail!("CJS module can't be async.");
                }

                EcmascriptChunkItemOptions {
                    strict,
                    externals,
                    supports_arrow_functions,
                    // These things are not available in ESM
                    module_and_exports: true,
                    ..Default::default()
                }
            },
            ..Default::default()
        }
        .cell())
    }
}

impl EcmascriptChunkItemContent {
    /// Builds the module factory without storing it in a cell, so a caller that only needs a
    /// derived form (e.g. the minified factory) doesn't persist a second copy of it.
    pub(crate) async fn module_factory(&self) -> Result<Code> {
        let mut code = CodeBuilder::new(false, self.source_maps.generation_options());
        for additional_id in self.additional_ids.iter() {
            writeln!(code, "{}, ", StringifyJs(&additional_id))?;
        }

        if self.options.supports_arrow_functions {
            code += "((";
        } else {
            code += "(function(";
        }
        if self.options.module_and_exports {
            code += "__turbopack_context__, module, exports";
        } else {
            code += "__turbopack_context__";
        }
        if self.options.supports_arrow_functions {
            code += ") => {\n";
        } else {
            code += "){\n";
        }

        if self.options.strict {
            // Recorded so that a chunk placing this factory in a strict context anyway can drop
            // it again (see `write_module_factories`).
            code.push_strict_directive();
            code += "\n\n";
        } else {
            code += "\n";
        }

        if self.options.async_module.is_some() {
            write!(code, "return {TURBOPACK_ASYNC_MODULE}")?;
            if self.options.supports_arrow_functions {
                code += "(async (";
            } else {
                code += "(async function(";
            }
            code += "__turbopack_handle_async_dependencies__, __turbopack_async_result__";
            if self.options.supports_arrow_functions {
                code += ") => {";
            } else {
                code += "){";
            }
            code += " try {\n";
        }

        let source_maps = self
            .source_maps
            .clone()
            .try_map_async(|map| async move {
                // Only the head holds `sources`; the rest of the map is shared with every other
                // factory of the module.
                let head = match &self.rewrite_source_path {
                    RewriteSourcePath::AbsoluteFilePath(path) => {
                        absolute_fileify_source_map(map.head(), path.clone()).await?
                    }
                    RewriteSourcePath::RelativeFilePath(path, relative_path) => {
                        relative_fileify_source_map(map.head(), path.clone(), relative_path.clone())
                            .await?
                    }
                    RewriteSourcePath::None => map.head().clone(),
                };
                map.to_section_map(head).await
            })
            .await?;
        code.push_source(&self.inner_code, source_maps)?;

        if let Some(opts) = &self.options.async_module {
            write!(
                code,
                "__turbopack_async_result__();\n}} catch(e) {{ __turbopack_async_result__(e); }} \
                 }}, {});",
                opts.has_top_level_await
            )?;
        }

        code += "})";

        Ok(code.build())
    }
}

#[derive(PartialEq, Eq, Default, Debug, Clone, NonLocalValue, Encode, Decode)]
pub struct EcmascriptChunkItemOptions {
    /// Whether this chunk item should be in "use strict" mode.
    pub strict: bool,
    /// Whether this chunk item's module factory should include a `module` and
    /// `exports` argument.
    pub module_and_exports: bool,
    /// Whether this chunk item's module factory should include a
    /// `__turbopack_external_require__` argument.
    pub externals: bool,
    /// Whether this chunk item's module is async (either has a top level await
    /// or is importing async modules).
    pub async_module: Option<AsyncModuleOptions>,
    /// Whether the environment supports arrow functions (e.g. when targeting modern browsers).
    pub supports_arrow_functions: bool,
    pub placeholder_for_future_extensions: (),
}

#[turbo_tasks::task_input]
#[derive(Debug, Clone, PartialEq, Eq, Hash, Encode, Decode)]
pub struct EcmascriptChunkItemWithAsyncInfo {
    pub chunk_item: ResolvedVc<Box<dyn EcmascriptChunkItem>>,
    pub async_info: Option<ResolvedVc<AsyncModuleInfo>>,
}

impl EcmascriptChunkItemWithAsyncInfo {
    pub fn from_chunk_item(
        chunk_item: &ChunkItemWithAsyncModuleInfo,
    ) -> Result<EcmascriptChunkItemWithAsyncInfo> {
        let ChunkItemWithAsyncModuleInfo {
            chunk_item,
            chunk_type: _,
            module: _,
            async_info,
        } = chunk_item;
        let Some(chunk_item) =
            ResolvedVc::try_downcast::<Box<dyn EcmascriptChunkItem>>(*chunk_item)
        else {
            bail!("Chunk item is not an ecmascript chunk item but reporting chunk type ecmascript");
        };
        Ok(EcmascriptChunkItemWithAsyncInfo {
            chunk_item,
            async_info: *async_info,
        })
    }
}

#[turbo_tasks::value_trait]
pub trait EcmascriptChunkItem: ChunkItem + OutputAssetsReference {
    /// Fetches the content of the chunk item with async module info.
    /// When `estimated` is true, it's ok to provide an estimated content, since it's only used for
    /// compute the chunking. When `estimated` is true, this function should not invoke other
    /// chunking operations that would cause cycles.
    #[turbo_tasks::plain_function]
    async fn content_with_async_module_info(
        &self,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
        estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>>;
}

/// A chunk item's content in the form a chunk is made of, see [`chunk_item_factory_content`].
pub(crate) enum ChunkItemFactoryContent {
    /// Not minified per item: the content as the module produced it. Its factory is built (and
    /// cached) by [`EcmascriptChunkItemExt::code`], or the whole chunk is minified later.
    Unminified(Vc<EcmascriptChunkItemContent>),
    /// Minified per item: the minified module factory's persisted cells, and whether it must run
    /// in strict mode.
    Minified {
        factory: Vc<CodeCells>,
        strict: bool,
    },
}

/// The content of a chunk item as it goes into a chunk, so that chunk size estimation and code
/// generation agree on what a chunk item is: minified on its own when `minify` carries the options
/// for it, the raw content otherwise.
///
/// Fails if the content failed to generate. Callers decide what that means: sizing counts the item
/// as empty, code generation falls back to [`EcmascriptChunkItemExt::code`], which reports the
/// error.
pub(crate) async fn chunk_item_factory_content(
    chunk_item: ResolvedVc<Box<dyn EcmascriptChunkItem>>,
    async_module_info: Option<Vc<AsyncModuleInfo>>,
    estimated: bool,
    minify: Option<Vc<ChunkItemMinifyOptions>>,
    source_maps: bool,
) -> Result<ChunkItemFactoryContent> {
    let content = chunk_item
        .content_with_async_module_info(async_module_info, estimated)
        .await?;
    Ok(match minify {
        Some(options) => ChunkItemFactoryContent::Minified {
            // Reading the content here surfaces a generation error before minifying rather than
            // inside it.
            strict: *chunk_item_content_strict(content).await?,
            factory: minified_module_factory(content, source_maps, options),
        },
        None => ChunkItemFactoryContent::Unminified(content),
    })
}

/// Whether a chunk item's factory must run in strict mode, see [`chunk_item_factory_content`].
///
/// A task of its own so that its output is persisted: the content isn't (it only lives in memory,
/// and the module content it's made from only persists a hash), so reading it after a cache
/// restore would regenerate the module's code.
#[turbo_tasks::function]
async fn chunk_item_content_strict(content: Vc<EcmascriptChunkItemContent>) -> Result<Vc<bool>> {
    Ok(Vc::cell(content.await?.options.strict))
}

#[turbo_tasks::value(shared)]
pub struct EcmascriptChunkItemCode {
    pub code: ResolvedVc<CodeCells>,
    pub strict: bool,
}

pub trait EcmascriptChunkItemExt {
    /// Generates the module factory and returns whether it must run in strict mode.
    fn code(
        self: Vc<Self>,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
    ) -> Vc<EcmascriptChunkItemCode>;
}

impl<T> EcmascriptChunkItemExt for T
where
    T: Upcast<Box<dyn EcmascriptChunkItem>>,
{
    /// Generates the module factory for this chunk item.
    fn code(
        self: Vc<Self>,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
    ) -> Vc<EcmascriptChunkItemCode> {
        module_factory_with_code_generation_issue(Vc::upcast_non_strict(self), async_module_info)
    }
}

#[turbo_tasks::function]
async fn module_factory_with_code_generation_issue(
    chunk_item: Vc<Box<dyn EcmascriptChunkItem>>,
    async_module_info: Option<Vc<AsyncModuleInfo>>,
) -> Result<Vc<EcmascriptChunkItemCode>> {
    let (code, strict) = module_factory_code(chunk_item, async_module_info).await?;
    Ok(EcmascriptChunkItemCode {
        code: code.resolved_code_cells(),
        strict,
    }
    .cell())
}

/// Generates the module factory for `chunk_item` (in the current task, without storing it in
/// cells) and whether it must run in strict mode. If generating the factory fails, emits a
/// [`CodeGenerationIssue`] and returns a factory throwing the error.
///
/// [`EcmascriptChunkItemExt::code`] stores the result as cells of its own task. Minified
/// factories are built from the content cell instead, see
/// [`crate::chunk::minified_module_factory`].
async fn module_factory_code(
    chunk_item: Vc<Box<dyn EcmascriptChunkItem>>,
    async_module_info: Option<Vc<AsyncModuleInfo>>,
) -> Result<(Code, bool)> {
    async fn get_content(
        chunk_item: Vc<Box<dyn EcmascriptChunkItem>>,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
    ) -> Result<ReadRef<EcmascriptChunkItemContent>> {
        chunk_item
            .content_with_async_module_info(async_module_info, false)
            .await?
            .await
    }

    let (code, strict) = match get_content(chunk_item, async_module_info).await {
        Ok(content) => (content.module_factory().await, content.options.strict),
        Err(error) => (Err(error), false),
    };
    let code = match code {
        Ok(factory) => factory,
        Err(error) => {
            let id = chunk_item.asset_ident().to_string().await;
            let id = id.as_ref().map_or("unknown", |id| &**id);

            // ast-grep-ignore: no-context-format
            let error = error.context(format!(
                "An error occurred while generating the chunk item {id}"
            ));
            let error_message = format!("{}", PrettyPrintError(&error)).into();
            let js_error_message = serde_json::to_string(&error_message)?;
            CodeGenerationIssue {
                severity: IssueSeverity::Error,
                path: chunk_item.asset_ident().await?.path.clone(),
                title: StyledString::Text(rcstr!("Code generation for chunk item errored"))
                    .resolved_cell(),
                message: StyledString::Text(error_message).resolved_cell(),
                source: None,
            }
            .resolved_cell()
            .emit();
            let mut code = CodeBuilder::new(false, SourceMapGenerationOptions::NONE);
            code += "(() => {{\n\n";
            writeln!(code, "throw new Error({error});", error = js_error_message)?;
            code += "\n}})";
            code.build()
        }
    };
    Ok((code, strict))
}

/// Generic chunk item that wraps any EcmascriptChunkPlaceable module.
/// This replaces the need for individual per-module ChunkItem wrapper structs.
#[turbo_tasks::value]
pub struct EcmascriptModuleChunkItem {
    module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    module_graph: ResolvedVc<ModuleGraph>,
}

/// Factory function to create an EcmascriptModuleChunkItem.
/// Use this instead of implementing ChunkableModule::as_chunk_item() on each module.
pub fn ecmascript_chunk_item(
    module: ResolvedVc<Box<dyn EcmascriptChunkPlaceable>>,
    module_graph: ResolvedVc<ModuleGraph>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
) -> Vc<Box<dyn ChunkItem>> {
    Vc::upcast(
        EcmascriptModuleChunkItem {
            module,
            chunking_context,
            module_graph,
        }
        .cell(),
    )
}

#[turbo_tasks::value_impl]
impl ChunkItem for EcmascriptModuleChunkItem {
    #[turbo_tasks::function]
    fn asset_ident(&self) -> Vc<AssetIdent> {
        self.module.ident()
    }

    #[turbo_tasks::function]
    fn content_ident(&self) -> Vc<AssetIdent> {
        self.module
            .chunk_item_content_ident(*self.chunking_context, *self.module_graph)
    }

    #[turbo_tasks::plain_function]
    fn ty(&self) -> Vc<Box<dyn ChunkType>> {
        Vc::upcast(Vc::<EcmascriptChunkType>::default())
    }

    #[turbo_tasks::function]
    fn module(&self) -> Vc<Box<dyn Module>> {
        Vc::upcast(*self.module)
    }

    #[turbo_tasks::plain_function]
    fn chunking_context(&self) -> Vc<Box<dyn ChunkingContext>> {
        *self.chunking_context
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for EcmascriptModuleChunkItem {
    #[turbo_tasks::function]
    fn references(&self) -> Vc<turbopack_core::output::OutputAssetsWithReferenced> {
        self.module
            .chunk_item_output_assets(*self.chunking_context, *self.module_graph)
    }
}

#[turbo_tasks::value_impl]
impl EcmascriptChunkItem for EcmascriptModuleChunkItem {
    #[turbo_tasks::plain_function]
    async fn content_with_async_module_info(
        &self,
        async_module_info: Option<Vc<AsyncModuleInfo>>,
        estimated: bool,
    ) -> Result<Vc<EcmascriptChunkItemContent>> {
        Ok(self.module.chunk_item_content(
            *self.chunking_context,
            *self.module_graph,
            async_module_info,
            estimated,
        ))
    }
}
