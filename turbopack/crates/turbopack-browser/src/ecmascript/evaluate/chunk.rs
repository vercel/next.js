use std::io::Write;

use anyhow::Result;
use either::Either;
use indoc::writedoc;
use serde::Serialize;
use turbo_rcstr::rcstr;
use turbo_tasks::{ResolvedVc, TryJoinIterExt, ValueToString, Vc, turbobail};
use turbo_tasks_fs::{File, FileContent, FileSystemPath};
use turbopack_core::{
    asset::{Asset, AssetContent},
    chunk::{
        ChunkData, ChunkingContext, ChunksData, EvaluatableAssets, ModuleChunkItemIdExt, ModuleId,
    },
    code_builder::{Code, CodeBuilder},
    ident::AssetIdent,
    json::RcJsonRawValue,
    module::Module,
    module_graph::ModuleGraph,
    output::{OutputAsset, OutputAssets, OutputAssetsReference, OutputAssetsWithReferenced},
    source_map::{GenerateSourceMap, SourceMapAsset, SourceMapType},
};
use turbopack_ecmascript::{
    chunk::{EcmascriptChunkData, EcmascriptChunkPlaceable},
    emit_options::EcmascriptEmitOptions,
    minify::minify,
    utils::StringifyJs,
};
use turbopack_ecmascript_runtime::RuntimeType;

use crate::{
    BrowserChunkingContext,
    chunking_context::{CURRENT_CHUNK_METHOD_DOCUMENT_CURRENT_SCRIPT_EXPR, CurrentChunkMethod},
};

/// An Ecmascript chunk that registers an entrypoint's chunks and runtime module
/// IDs onto the `globalThis["TURBOPACK"]` queue, which the shared
/// [`crate::ecmascript::evaluate::runtime::EcmascriptBrowserRuntimeChunk`] drains.
#[turbo_tasks::value(shared)]
#[derive(ValueToString)]
#[value_to_string("Ecmascript Browser Evaluate Chunk")]
pub(crate) struct EcmascriptBrowserEvaluateChunk {
    chunking_context: ResolvedVc<BrowserChunkingContext>,
    ident: ResolvedVc<AssetIdent>,
    other_chunks: ResolvedVc<OutputAssets>,
    evaluatable_assets: ResolvedVc<EvaluatableAssets>,
    // TODO(sokra): It's weird to use ModuleGraph here, we should convert evaluatable_assets to a
    // list of chunk items before passing it to this struct.
    module_graph: ResolvedVc<ModuleGraph>,
}

#[turbo_tasks::value_impl]
impl EcmascriptBrowserEvaluateChunk {
    /// Creates a new [`Vc<EcmascriptBrowserEvaluateChunk>`].
    #[turbo_tasks::function]
    pub fn new(
        chunking_context: ResolvedVc<BrowserChunkingContext>,
        ident: ResolvedVc<AssetIdent>,
        other_chunks: ResolvedVc<OutputAssets>,
        evaluatable_assets: ResolvedVc<EvaluatableAssets>,
        module_graph: ResolvedVc<ModuleGraph>,
    ) -> Vc<Self> {
        EcmascriptBrowserEvaluateChunk {
            chunking_context,
            ident,
            other_chunks,
            evaluatable_assets,
            module_graph,
        }
        .cell()
    }

    #[turbo_tasks::function]
    async fn chunks_data(&self) -> Result<Vc<ChunksData>> {
        Ok(ChunkData::from_assets(
            self.chunking_context.output_root().owned().await?,
            *self.other_chunks,
        ))
    }

    /// The params for bootstrapping: `{ otherChunks, runtimeModuleIds }`. This
    /// describes which other chunks must load and which runtime modules to instantiate.
    ///
    /// The emitted evaluate-chunk file ([`Self::code`]) reuses these same params,
    /// wrapping them as `push([selfPath, params])`. Next.js inlines them in production.
    #[turbo_tasks::function]
    pub(crate) async fn chunk_group_bootstrap_params(self: Vc<Self>) -> Result<Vc<RcJsonRawValue>> {
        let this = self.await?;

        let other_chunks_data = self.chunks_data().await?;
        let other_chunks_data = other_chunks_data.iter().try_join().await?;
        let other_chunks_data: Vec<_> = other_chunks_data
            .iter()
            .map(|chunk_data| EcmascriptChunkData::new(chunk_data))
            .collect();

        let runtime_module_ids = this
            .evaluatable_assets
            .await?
            .iter()
            .map({
                let chunking_context = this.chunking_context;
                move |entry| async move {
                    if let Some(placeable) =
                        ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(*entry)
                    {
                        Ok(Some(
                            placeable
                                .chunk_item_id(Vc::upcast(*chunking_context))
                                .await?,
                        ))
                    } else {
                        Ok(None)
                    }
                }
            })
            .try_join()
            .await?
            .into_iter()
            .flatten()
            .collect();

        let params = EcmascriptBrowserChunkRuntimeParams {
            other_chunks: &other_chunks_data,
            runtime_module_ids,
        };

        Ok(RcJsonRawValue::from_serialize(&params)?.cell())
    }

    #[turbo_tasks::function]
    pub(crate) async fn code(self: Vc<Self>) -> Result<Vc<Code>> {
        let this = self.await?;
        let source_map_generation_options = *this
            .chunking_context
            .source_map_generation_options()
            .await?;

        let params = self.chunk_group_bootstrap_params().await?;
        // Use the configured chunk loading global variable to store the chunk here.
        // This allows multiple runtimes to coexist on the same page when using different global
        // names.
        let chunk_loading_global = this.chunking_context.chunk_loading_global().await?;
        let use_string_literal = matches!(
            *this.chunking_context.current_chunk_method().await?,
            CurrentChunkMethod::StringLiteral
        );
        // Lifetime hack to keep the path read alive for the borrow below.
        let chunk_path;
        let script_or_path = if use_string_literal {
            let output_root = this.chunking_context.output_root().await?;
            chunk_path = self.path().await?;
            let chunk_server_path = if let Some(path) = output_root.get_path_to(&chunk_path) {
                path
            } else {
                turbobail!("chunk path {chunk_path} is not in output root {output_root}");
            };
            Either::Left(StringifyJs(chunk_server_path))
        } else {
            Either::Right(CURRENT_CHUNK_METHOD_DOCUMENT_CURRENT_SCRIPT_EXPR)
        };
        let mut code = CodeBuilder::new(
            *this.chunking_context.debug_ids_enabled().await?,
            source_map_generation_options,
        );
        writedoc! {
            code,
            // `||=` would be better but we need to be es2020 compatible.
            // `x || (x = default)` avoids _writing_ the property in the common case.
            r#"
                (globalThis[{chunk_loading_global}] || (globalThis[{chunk_loading_global}] = [])).push([
                    {script_or_path},
                    {params}
                ]);
            "#,
            chunk_loading_global = StringifyJs(&chunk_loading_global),
            script_or_path = script_or_path,
            params = params.get(),
        }?;

        // When the runtime is not shared across routes, inline the full browser runtime into this
        // evaluate chunk so the route is self-contained (the pre-shared-runtime behavior). When it
        // is shared, the runtime lives in a separate `runtime.js` asset instead.
        if !*this.chunking_context.shared_runtime().await? {
            let environment = this.chunking_context.environment();
            let output_root_to_root_path = this
                .chunking_context
                .output_root_to_root_path()
                .owned()
                .await?;
            let asset_context =
                turbopack::get_runtime_asset_context(environment, source_map_generation_options);
            let runtime_type = *this.chunking_context.runtime_type().await?;
            // Detect async modules and runtime capabilities from the whole-app graph in
            // production. In development the graph is per-page, so always include all helpers.
            let include_async_module_runtime = if matches!(runtime_type, RuntimeType::Production) {
                *this.module_graph.has_async_modules().await?
            } else {
                true
            };
            let capabilities = if matches!(runtime_type, RuntimeType::Production) {
                *crate::chunking_context::compute_browser_runtime_capabilities(
                    *this.chunking_context,
                    *this.module_graph,
                    environment,
                )
                .await?
            } else {
                turbopack_ecmascript::runtime_functions::EcmascriptRuntimeCapabilities::all()
            };
            match runtime_type {
                RuntimeType::Production | RuntimeType::Development => {
                    let runtime_code = turbopack_ecmascript_runtime::get_browser_runtime_code(
                        asset_context,
                        source_map_generation_options,
                        this.chunking_context.chunk_base_path(),
                        this.chunking_context.asset_suffix(),
                        runtime_type,
                        output_root_to_root_path,
                        this.chunking_context.chunk_loading_global(),
                        this.chunking_context.cross_origin(),
                        this.chunking_context.chunk_load_retry(),
                        this.chunking_context.chunk_loading(),
                        turbopack_ecmascript_runtime::BrowserRuntimeOptions {
                            include_async_module_runtime,
                            support_component_chunks: *this
                                .chunking_context
                                .generate_component_chunks()
                                .await?,
                            support_module_federation: *this
                                .chunking_context
                                .support_module_federation()
                                .await?,
                            bootstrap_metadata_attribute: this
                                .chunking_context
                                .bootstrap_metadata_attribute()
                                .owned()
                                .await?,
                            capabilities,
                        },
                    );
                    code.push_code(&*runtime_code.await?)?;
                }
                #[cfg(feature = "test")]
                RuntimeType::Dummy => {
                    let runtime_code = turbopack_ecmascript_runtime::get_dummy_runtime_code();
                    code.push_code(&runtime_code)?;
                }
            }
        }

        let mut code = code.build();

        let ecma_opts =
            EcmascriptEmitOptions::get_or_default(Vc::upcast(*this.chunking_context)).await?;
        if let Some(ref swc_opts) = ecma_opts.standalone_minify_options {
            code = minify(
                code,
                this.chunking_context
                    .emitted_source_map_type()
                    .await?
                    .is_some(),
                swc_opts,
            )?;
        }

        Ok(code.cell())
    }

    #[turbo_tasks::function]
    async fn ident_for_path(&self) -> Result<Vc<AssetIdent>> {
        let mut ident = self
            .ident
            .owned()
            .await?
            .with_modifier(rcstr!("ecmascript browser evaluate chunk"));

        let evaluatable_assets = self.evaluatable_assets.await?;
        ident.modifiers.extend(
            evaluatable_assets
                .iter()
                .map(|entry| entry.ident_string().owned())
                .try_join()
                .await?,
        );
        ident.modifiers.extend(
            self.other_chunks
                .await?
                .iter()
                .map(|chunk| chunk.path().to_string().owned())
                .try_join()
                .await?,
        );

        Ok(ident.into_vc())
    }

    #[turbo_tasks::function]
    async fn source_map(self: Vc<Self>) -> Result<Vc<SourceMapAsset>> {
        let this = self.await?;
        Ok(SourceMapAsset::new(
            Vc::upcast(*this.chunking_context),
            self.ident_for_path(),
            Vc::upcast(self),
            rcstr!(".js"),
        ))
    }
}

#[turbo_tasks::value_impl]
impl OutputAssetsReference for EcmascriptBrowserEvaluateChunk {
    #[turbo_tasks::function]
    async fn references(self: Vc<Self>) -> Result<Vc<OutputAssetsWithReferenced>> {
        let this = self.await?;
        let mut references = Vec::new();

        let include_source_map = *this
            .chunking_context
            .reference_chunk_source_maps(Vc::upcast(self))
            .await?;

        if include_source_map {
            references.push(ResolvedVc::upcast(self.source_map().to_resolved().await?));
        }

        references.extend(this.other_chunks.await?.iter().copied());

        Ok(OutputAssetsWithReferenced::from_assets(Vc::cell(
            references,
        )))
    }
}

#[turbo_tasks::value_impl]
impl OutputAsset for EcmascriptBrowserEvaluateChunk {
    #[turbo_tasks::function]
    async fn path(self: Vc<Self>) -> Result<Vc<FileSystemPath>> {
        let this = self.await?;
        let ident = self.ident_for_path();
        Ok(this.chunking_context.chunk_path(
            Some(Vc::upcast(self)),
            ident,
            Some(rcstr!("turbopack")),
            rcstr!(".js"),
        ))
    }
}

#[turbo_tasks::value_impl]
impl Asset for EcmascriptBrowserEvaluateChunk {
    #[turbo_tasks::function]
    async fn content(self: Vc<Self>) -> Result<Vc<AssetContent>> {
        Ok(AssetContent::file(
            FileContent::Content(File::from(
                self.code()
                    .to_rope_with_magic_comments(
                        *self
                            .await?
                            .chunking_context
                            .emitted_source_map_type()
                            .await?,
                        || self.source_map(),
                    )
                    .await?,
            ))
            .cell(),
        ))
    }
}

#[turbo_tasks::value_impl]
impl GenerateSourceMap for EcmascriptBrowserEvaluateChunk {
    #[turbo_tasks::function]
    fn generate_source_map(self: Vc<Self>, ty: SourceMapType) -> Vc<FileContent> {
        self.code().generate_source_map(ty)
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EcmascriptBrowserChunkRuntimeParams<'a, T> {
    /// Other chunks in the chunk group this chunk belongs to, if any. Does not
    /// include the chunk itself.
    ///
    /// These chunks must be loaed before the runtime modules can be
    /// instantiated.
    other_chunks: &'a [T],
    /// List of module IDs that this chunk should instantiate when executed.
    runtime_module_ids: Vec<ModuleId>,
}
