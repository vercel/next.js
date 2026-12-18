use anyhow::{Context, Result, bail};
use auto_hash_map::AutoMap;
use smallvec::{SmallVec, smallvec};
use tracing::Instrument;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, TryJoinIterExt, Upcast, ValueToString, ValueToStringRef, Vc};
use turbo_tasks_fs::FileSystemPath;
use turbo_tasks_hash::HashAlgorithm;
use turbopack_browser::BrowserChunkingContext;
use turbopack_core::{
    asset::{Asset, AssetContent},
    chunk::{
        AssetSuffix, Chunk, ChunkGroupResult, ChunkItem, ChunkItemOrBatchWithAsyncModuleInfo,
        ChunkItemWithAsyncModuleInfo, ChunkType, ChunkableModule, ChunkingConfig, ChunkingConfigs,
        ChunkingContext, ContentHashing, EmitOption, EmitOptions, EntryChunkGroupResult,
        EvaluatableAsset, SourceMapSourceType, UnusedReferences, UrlBehavior,
        WorkerConfigurationOptions,
        availability_info::AvailabilityInfo,
        chunk_group::{MakeChunkGroupResult, make_chunk_group},
        chunk_id_strategy::ModuleIdStrategy,
        worker_type::WorkerType,
    },
    environment::{EdgeWorkerEnvironment, Environment, ExecutionEnvironment, NodeJsVersion},
    ident::AssetIdent,
    module::Module,
    module_graph::{
        ModuleGraph,
        binding_usage_info::{BindingUsageInfo, ModuleExportUsage},
        chunk_group_info::ChunkGroupKey,
    },
    output::{OutputAsset, OutputAssets},
    source_map::{OptionSourceMapType, SourceMapGenerationOptions, SourceMapType},
};
use turbopack_ecmascript::{
    async_chunk::module::AsyncLoaderModule,
    chunk::{EcmascriptChunk, EcmascriptChunkPlaceable},
    manifest::{chunk_asset::ManifestAsyncModule, loader_module::ManifestLoaderModule},
    worker_chunk::module::{WorkerLoaderModule, worker_loader_asset_ident_for},
};
use turbopack_ecmascript_runtime::RuntimeType;

use crate::ecmascript::node::{
    chunk::EcmascriptBuildNodeChunk,
    entry::{chunk::EcmascriptBuildNodeEntryChunk, chunk_list::EcmascriptBuildNodeChunkList},
};

/// A builder for [`Vc<NodeJsChunkingContext>`].
pub struct NodeJsChunkingContextBuilder {
    chunking_context: NodeJsChunkingContext,
}

impl NodeJsChunkingContextBuilder {
    pub fn asset_prefix(mut self, asset_prefix: Option<RcStr>) -> Self {
        self.chunking_context.asset_prefix = asset_prefix;
        self
    }

    pub fn asset_prefix_override(mut self, tag: RcStr, prefix: RcStr) -> Self {
        self.chunking_context.asset_prefixes.insert(tag, prefix);
        self
    }

    pub fn asset_root_path_override(mut self, tag: RcStr, path: FileSystemPath) -> Self {
        self.chunking_context.asset_root_paths.insert(tag, path);
        self
    }

    pub fn client_roots_override(mut self, tag: RcStr, path: FileSystemPath) -> Self {
        self.chunking_context.client_roots.insert(tag, path);
        self
    }

    pub fn url_behavior_override(mut self, tag: RcStr, behavior: UrlBehavior) -> Self {
        self.chunking_context.url_behaviors.insert(tag, behavior);
        self
    }

    pub fn default_url_behavior(mut self, behavior: UrlBehavior) -> Self {
        self.chunking_context.default_url_behavior = Some(behavior);
        self
    }

    pub fn emit_option(mut self, opt: ResolvedVc<Box<dyn EmitOption>>) -> Self {
        self.chunking_context.emit_options.push(opt);
        self
    }

    pub fn emit_options(
        mut self,
        opts: impl IntoIterator<Item = ResolvedVc<Box<dyn EmitOption>>>,
    ) -> Self {
        self.chunking_context.emit_options.extend(opts);
        self
    }

    pub fn source_map_generation_options(mut self, options: SourceMapGenerationOptions) -> Self {
        self.chunking_context.source_map_generation_options = Some(options);
        self
    }

    /// Selects the source map variant emitted to disk.
    pub fn emitted_source_map_type(
        mut self,
        emitted_source_map_type: Option<SourceMapType>,
    ) -> Self {
        self.chunking_context.emitted_source_map_type = emitted_source_map_type;
        self
    }

    pub fn nested_async_availability(mut self, enable_nested_async_availability: bool) -> Self {
        self.chunking_context.enable_nested_async_availability = enable_nested_async_availability;
        self
    }

    pub fn module_merging(mut self, enable_module_merging: bool) -> Self {
        self.chunking_context.enable_module_merging = enable_module_merging;
        self
    }

    pub fn dynamic_chunk_content_loading(
        mut self,
        enable_dynamic_chunk_content_loading: bool,
    ) -> Self {
        self.chunking_context.enable_dynamic_chunk_content_loading =
            enable_dynamic_chunk_content_loading;
        self
    }

    pub fn runtime_type(mut self, runtime_type: RuntimeType) -> Self {
        self.chunking_context.runtime_type = runtime_type;
        self
    }

    pub fn manifest_chunks(mut self, manifest_chunks: bool) -> Self {
        self.chunking_context.manifest_chunks = manifest_chunks;
        self
    }

    pub fn source_map_source_type(mut self, source_map_source_type: SourceMapSourceType) -> Self {
        self.chunking_context.source_map_source_type = source_map_source_type;
        self
    }

    pub fn module_id_strategy(mut self, module_id_strategy: ResolvedVc<ModuleIdStrategy>) -> Self {
        self.chunking_context.module_id_strategy = Some(module_id_strategy);
        self
    }

    pub fn export_usage(mut self, export_usage: Option<ResolvedVc<BindingUsageInfo>>) -> Self {
        self.chunking_context.export_usage = export_usage;
        self
    }

    pub fn unused_references(mut self, unused_references: ResolvedVc<UnusedReferences>) -> Self {
        self.chunking_context.unused_references = Some(unused_references);
        self
    }

    pub fn chunking_config<T>(mut self, ty: ResolvedVc<T>, chunking_config: ChunkingConfig) -> Self
    where
        T: Upcast<Box<dyn ChunkType>>,
    {
        self.chunking_context
            .chunking_configs
            .push((ResolvedVc::upcast_non_strict(ty), chunking_config));
        self
    }

    pub fn debug_ids(mut self, debug_ids: bool) -> Self {
        self.chunking_context.debug_ids = debug_ids;
        self
    }

    pub fn worker_forwarded_globals(mut self, globals: Vec<RcStr>) -> Self {
        self.chunking_context
            .worker_forwarded_globals
            .extend(globals);
        self
    }

    pub fn asset_content_hashing(mut self, content_hashing: ContentHashing) -> Self {
        self.chunking_context.asset_content_hashing = content_hashing;
        self
    }

    pub fn hash_salt(mut self, salt: ResolvedVc<RcStr>) -> Self {
        self.chunking_context.hash_salt = salt;
        self
    }

    /// Marks this context as being shared by multiple independent module graphs, each of which
    /// only sees part of what is written to `chunk_root_path`.
    ///
    /// The runtime chunk is emitted to a fixed path (`[turbopack]_runtime.js`), so every graph
    /// sharing this context writes the same file. Optional runtime features must therefore not be
    /// decided from a single graph: one graph would omit a helper that another graph's chunks
    /// call, and which variant lands on disk depends on emission order.
    pub fn shared_runtime_chunk(mut self, shared_runtime_chunk: bool) -> Self {
        self.chunking_context.shared_runtime_chunk = shared_runtime_chunk;
        self
    }

    /// Builds the chunking context.
    pub fn build(self) -> Vc<NodeJsChunkingContext> {
        NodeJsChunkingContext::cell(self.chunking_context)
    }
}

/// A chunking context for build mode.
#[turbo_tasks::value]
#[derive(Debug, Clone)]
pub struct NodeJsChunkingContext {
    /// The root path of the project
    root_path: FileSystemPath,
    /// This path is used to compute the url to request chunks or assets from
    output_root: FileSystemPath,
    /// The relative path from the output_root to the root_path.
    output_root_to_root_path: RcStr,
    /// This path is used to compute the url to request chunks or assets from
    client_root: FileSystemPath,
    /// This path is used to compute the url to request chunks or assets from
    client_roots: AutoMap<RcStr, FileSystemPath>,
    /// Chunks are placed at this path
    chunk_root_path: FileSystemPath,
    /// Static assets are placed at this path
    asset_root_path: FileSystemPath,
    /// Static assets are placed at this path
    asset_root_paths: AutoMap<RcStr, FileSystemPath>,
    /// Static assets requested from this url base
    asset_prefix: Option<RcStr>,
    /// Static assets requested from this url base
    asset_prefixes: AutoMap<RcStr, RcStr>,
    /// URL behavior overrides for different tags.
    url_behaviors: AutoMap<RcStr, UrlBehavior>,
    /// Default URL behavior when no tag-specific override is found.
    default_url_behavior: Option<UrlBehavior>,
    /// The environment chunks will be evaluated in.
    environment: ResolvedVc<Environment>,
    /// The kind of runtime to include in the output.
    runtime_type: RuntimeType,
    /// Enable nested async availability for this chunking
    enable_nested_async_availability: bool,
    /// Enable module merging
    enable_module_merging: bool,
    /// Enable dynamic chunk content loading.
    enable_dynamic_chunk_content_loading: bool,
    /// Crate-specific emit options (e.g. JS/CSS minification settings).
    emit_options: Vec<ResolvedVc<Box<dyn EmitOption>>>,
    /// Whether to generate source maps
    emitted_source_map_type: Option<SourceMapType>,
    source_map_generation_options: Option<SourceMapGenerationOptions>,
    /// Whether to use manifest chunks for lazy compilation
    manifest_chunks: bool,
    /// The strategy to use for generating module ids
    module_id_strategy: Option<ResolvedVc<ModuleIdStrategy>>,
    /// The module export usage info, if available.
    export_usage: Option<ResolvedVc<BindingUsageInfo>>,
    /// Which references are unused and should be skipped (e.g. during codegen).
    unused_references: Option<ResolvedVc<UnusedReferences>>,
    /// The strategy to use for generating source map source uris
    source_map_source_type: SourceMapSourceType,
    /// The chunking configs
    chunking_configs: Vec<(ResolvedVc<Box<dyn ChunkType>>, ChunkingConfig)>,
    /// Enable debug IDs for chunks and source maps.
    debug_ids: bool,
    /// Global variable names to forward to workers (e.g. NEXT_DEPLOYMENT_ID)
    worker_forwarded_globals: Vec<RcStr>,
    /// Content hashing for asset filenames.
    asset_content_hashing: ContentHashing,
    /// Salt mixed into chunk and asset content hashes. Empty string means no salt.
    hash_salt: ResolvedVc<RcStr>,
    /// Whether the runtime chunk is shared with other module graphs using this context.
    /// See [`NodeJsChunkingContextBuilder::shared_runtime_chunk`].
    shared_runtime_chunk: bool,
}

impl NodeJsChunkingContext {
    /// Creates a new chunking context builder.
    pub fn builder(
        root_path: FileSystemPath,
        output_root: FileSystemPath,
        output_root_to_root_path: RcStr,
        client_root: FileSystemPath,
        chunk_root_path: FileSystemPath,
        asset_root_path: FileSystemPath,
        environment: ResolvedVc<Environment>,
        runtime_type: RuntimeType,
    ) -> NodeJsChunkingContextBuilder {
        NodeJsChunkingContextBuilder {
            chunking_context: NodeJsChunkingContext {
                root_path,
                output_root,
                output_root_to_root_path,
                client_root,
                client_roots: Default::default(),
                chunk_root_path,
                asset_root_path,
                asset_root_paths: Default::default(),
                asset_prefix: None,
                asset_prefixes: Default::default(),
                url_behaviors: Default::default(),
                default_url_behavior: None,
                enable_nested_async_availability: false,
                enable_module_merging: false,
                enable_dynamic_chunk_content_loading: false,
                environment,
                runtime_type,
                emit_options: vec![],
                emitted_source_map_type: Some(SourceMapType::Full),
                source_map_generation_options: None,
                manifest_chunks: false,
                source_map_source_type: SourceMapSourceType::TurbopackUri,
                module_id_strategy: None,
                export_usage: None,
                unused_references: None,
                chunking_configs: Default::default(),
                debug_ids: false,
                worker_forwarded_globals: vec![],
                asset_content_hashing: ContentHashing::Direct { length: 13 },
                hash_salt: ResolvedVc::cell(RcStr::default()),
                shared_runtime_chunk: false,
            },
        }
    }
}

#[turbo_tasks::value_impl]
impl NodeJsChunkingContext {
    /// Returns the kind of runtime to include in output chunks.
    ///
    /// This is defined directly on `NodeJsChunkingContext` so it is zero-cost
    /// when `RuntimeType` has a single variant.
    #[turbo_tasks::function]
    pub fn runtime_type(&self) -> Vc<RuntimeType> {
        self.runtime_type.cell()
    }

    #[turbo_tasks::function]
    pub fn hash_salt(&self) -> Vc<RcStr> {
        *self.hash_salt
    }

    #[turbo_tasks::function]
    pub fn asset_prefix(&self) -> Vc<Option<RcStr>> {
        Vc::cell(self.asset_prefix.clone())
    }

    /// Creates a standalone server-HMR tracking anchor at `path` covering
    /// `chunks`, without producing an evaluate chunk.
    ///
    /// Unlike the browser's `hmr_chunk_list`, the caller supplies an explicit
    /// output `path` so the anchor can be placed alongside the App Router
    /// entries it belongs to (under `server/app/`). This is what lets the
    /// aggregate server-HMR subscription scope tracking to App Router: the
    /// anchor for client-component SSR chunks (which are physically emitted
    /// under the shared `server/chunks/ssr/`) is registered under the app
    /// entry's directory so it rides the same App Router scope.
    #[turbo_tasks::function]
    pub async fn server_hmr_chunk_list(
        self: ResolvedVc<Self>,
        path: FileSystemPath,
        chunks: Vc<OutputAssets>,
    ) -> Result<Vc<Box<dyn OutputAsset>>> {
        #[cfg(debug_assertions)]
        if !matches!(*self.runtime_type().await?, RuntimeType::Development) {
            bail!("server_hmr_chunk_list can only be used in development");
        }
        Ok(Vc::upcast(EcmascriptBuildNodeChunkList::new(
            *self, path, chunks,
        )))
    }

    /// Whether the runtime chunk is shared with other module graphs using this context, meaning no
    /// single graph may decide which optional runtime features to omit.
    /// See [`NodeJsChunkingContextBuilder::shared_runtime_chunk`].
    #[turbo_tasks::function]
    pub fn shared_runtime_chunk(&self) -> Vc<bool> {
        Vc::cell(self.shared_runtime_chunk)
    }

    #[turbo_tasks::function]
    async fn evaluated_context(&self) -> Result<Vc<Box<dyn ChunkingContext>>> {
        let mut builder = BrowserChunkingContext::builder(
            self.root_path.clone(),
            self.output_root.clone(),
            self.output_root_to_root_path.clone(),
            self.client_root.clone(),
            self.chunk_root_path.clone(),
            self.asset_root_path.clone(),
            Environment::new(ExecutionEnvironment::EdgeWorker(
                EdgeWorkerEnvironment {
                    node_version: NodeJsVersion::default().resolved_cell(),
                }
                .resolved_cell(),
            ))
            .to_resolved()
            .await?,
            self.runtime_type,
        )
        .emit_options(self.emit_options.iter().copied())
        .emitted_source_map_type(self.emitted_source_map_type)
        .source_map_source_type(self.source_map_source_type)
        .debug_ids(self.debug_ids)
        .export_usage(self.export_usage)
        .hash_salt(self.hash_salt)
        .module_merging(self.enable_module_merging)
        .worker_forwarded_globals(self.worker_forwarded_globals.clone())
        .asset_base_path(self.asset_prefix.clone())
        .asset_content_hashing(self.asset_content_hashing)
        .dynamic_chunk_content_loading(false);

        // An evaluated group has its own runtime, but static assets still use the
        // parent context's output locations and public URLs.
        for (tag, path) in &self.asset_root_paths {
            builder = builder.asset_root_path_override(tag.clone(), path.clone());
        }
        for (tag, path) in &self.client_roots {
            builder = builder.client_roots_override(tag.clone(), path.clone());
        }
        for (tag, prefix) in &self.asset_prefixes {
            builder = builder.asset_base_path_override(tag.clone(), prefix.clone());
        }
        for (tag, behavior) in &self.url_behaviors {
            builder = builder.url_behavior_override(tag.clone(), behavior.clone());
        }
        if let Some(behavior) = &self.default_url_behavior {
            builder = builder.default_url_behavior(behavior.clone());
        }

        if let Some(source_map_generation_options) = self.source_map_generation_options {
            builder = builder.source_map_generation_options(source_map_generation_options);
        }
        if let Some(module_id_strategy) = self.module_id_strategy {
            builder = builder.module_id_strategy(module_id_strategy);
        }
        if let Some(unused_references) = self.unused_references {
            builder = builder.unused_references(unused_references);
        }
        for (ty, config) in &self.chunking_configs {
            builder = builder.chunking_config(*ty, config.clone());
        }

        Ok(Vc::upcast(builder.build()))
    }
}

impl NodeJsChunkingContext {
    async fn generate_chunk(
        self: Vc<Self>,
        chunk: ResolvedVc<Box<dyn Chunk>>,
    ) -> Result<ResolvedVc<Box<dyn OutputAsset>>> {
        Ok(
            if let Some(ecmascript_chunk) = ResolvedVc::try_downcast_type::<EcmascriptChunk>(chunk)
            {
                ResolvedVc::upcast(
                    EcmascriptBuildNodeChunk::new(self, *ecmascript_chunk)
                        .to_resolved()
                        .await?,
                )
            } else if let Some(output_asset) =
                ResolvedVc::try_sidecast::<Box<dyn OutputAsset>>(chunk)
            {
                output_asset
            } else {
                bail!("Unable to generate output asset for chunk");
            },
        )
    }
}

#[turbo_tasks::value_impl]
impl ChunkingContext for NodeJsChunkingContext {
    #[turbo_tasks::function]
    fn source_map_generation_options(&self) -> Vc<SourceMapGenerationOptions> {
        self.source_map_generation_options
            .unwrap_or_else(|| {
                SourceMapGenerationOptions::from_emitted(self.emitted_source_map_type)
            })
            .cell()
    }

    #[turbo_tasks::function]
    fn emitted_source_map_type(&self) -> Vc<OptionSourceMapType> {
        Vc::cell(self.emitted_source_map_type)
    }

    #[turbo_tasks::function]
    fn name(&self) -> Vc<RcStr> {
        Vc::cell(rcstr!("unknown"))
    }

    #[turbo_tasks::function]
    fn root_path(&self) -> Vc<FileSystemPath> {
        self.root_path.clone().cell()
    }

    #[turbo_tasks::function]
    fn output_root(&self) -> Vc<FileSystemPath> {
        self.output_root.clone().cell()
    }

    #[turbo_tasks::function]
    fn output_root_to_root_path(&self) -> Vc<RcStr> {
        Vc::cell(self.output_root_to_root_path.clone())
    }

    #[turbo_tasks::function]
    fn environment(&self) -> Vc<Environment> {
        *self.environment
    }

    #[turbo_tasks::function]
    fn is_nested_async_availability_enabled(&self) -> Vc<bool> {
        Vc::cell(self.enable_nested_async_availability)
    }

    #[turbo_tasks::function]
    fn is_module_merging_enabled(&self) -> Vc<bool> {
        Vc::cell(self.enable_module_merging)
    }

    #[turbo_tasks::function]
    fn is_dynamic_chunk_content_loading_enabled(&self) -> Vc<bool> {
        Vc::cell(self.enable_dynamic_chunk_content_loading)
    }

    #[turbo_tasks::function]
    fn emit_options(&self) -> Vc<EmitOptions> {
        Vc::cell(self.emit_options.clone())
    }

    #[turbo_tasks::function]
    async fn asset_url(&self, ident: FileSystemPath, tag: Option<RcStr>) -> Result<Vc<RcStr>> {
        let asset_path = ident.to_string();

        let client_root = tag
            .as_ref()
            .and_then(|tag| self.client_roots.get(tag))
            .unwrap_or(&self.client_root);

        let asset_prefix = tag
            .as_ref()
            .and_then(|tag| self.asset_prefixes.get(tag))
            .or(self.asset_prefix.as_ref());

        let asset_path = asset_path
            .strip_prefix(&format!("{}/", client_root.path))
            .context("expected client root to contain asset path")?;

        Ok(Vc::cell(
            format!(
                "{}{}",
                asset_prefix.map(|s| s.as_str()).unwrap_or("/"),
                asset_path
            )
            .into(),
        ))
    }

    #[turbo_tasks::function]
    fn chunk_root_path(&self) -> Vc<FileSystemPath> {
        self.chunk_root_path.clone().cell()
    }

    #[turbo_tasks::function]
    async fn chunk_path(
        &self,
        _asset: Option<Vc<Box<dyn Asset>>>,
        ident: Vc<AssetIdent>,
        prefix: Option<RcStr>,
        extension: RcStr,
    ) -> Result<Vc<FileSystemPath>> {
        let root_path = self.chunk_root_path.clone();
        let name = ident
            .output_name(self.root_path.clone(), prefix, extension)
            .owned()
            .await?;
        Ok(root_path.join(&name)?.cell())
    }

    #[turbo_tasks::function]
    fn reference_chunk_source_maps(&self, _chunk: Vc<Box<dyn OutputAsset>>) -> Vc<bool> {
        Vc::cell(self.emitted_source_map_type.is_some())
    }

    #[turbo_tasks::function]
    fn source_map_source_type(&self) -> Vc<SourceMapSourceType> {
        self.source_map_source_type.cell()
    }

    #[turbo_tasks::function]
    fn chunking_configs(&self) -> Result<Vc<ChunkingConfigs>> {
        Ok(Vc::cell(self.chunking_configs.iter().cloned().collect()))
    }

    #[turbo_tasks::function]
    async fn asset_path(
        self: Vc<Self>,
        content: Vc<AssetContent>,
        original_asset_ident: Vc<AssetIdent>,
        tag: Option<RcStr>,
    ) -> Result<Vc<FileSystemPath>> {
        let this = self.await?;
        let source_path = original_asset_ident.await?.path.clone();
        let basename = source_path.file_name();
        let ContentHashing::Direct { length } = this.asset_content_hashing;
        let hash = content
            .content_hash(self.hash_salt(), HashAlgorithm::Xxh3Hash128Base38)
            .await?;
        let hash = hash
            .as_ref()
            .context("Missing content when trying to generate the content hash for static asset")?;
        let short_hash = &hash[..length as usize];
        let asset_path = match source_path.extension() {
            Some(ext) => format!(
                "{basename}.{short_hash}.{ext}",
                basename = &basename[..basename.len() - ext.len() - 1],
            ),
            None => format!("{basename}.{short_hash}"),
        };

        let asset_root_path = tag
            .as_ref()
            .and_then(|tag| this.asset_root_paths.get(tag))
            .unwrap_or(&this.asset_root_path);

        Ok(asset_root_path.join(&asset_path)?.cell())
    }

    #[turbo_tasks::function]
    fn url_behavior(&self, tag: Option<RcStr>) -> Vc<UrlBehavior> {
        tag.as_ref()
            .and_then(|tag| self.url_behaviors.get(tag))
            .cloned()
            .or_else(|| self.default_url_behavior.clone())
            .unwrap_or(UrlBehavior {
                suffix: AssetSuffix::Inferred,
                static_suffix: ResolvedVc::cell(None),
            })
            .cell()
    }

    #[turbo_tasks::function]
    async fn chunk_group(
        self: ResolvedVc<Self>,
        ident: Vc<AssetIdent>,
        chunk_groups: SmallVec<[ChunkGroupKey; 1]>,
        module_graph: ResolvedVc<ModuleGraph>,
        availability_info: AvailabilityInfo,
    ) -> Result<Vc<ChunkGroupResult>> {
        let span = tracing::info_span!("chunking", name = display(ident.to_string().await?));
        async move {
            let chunk_group_info = module_graph.chunk_group_info();
            let mut groups = SmallVec::with_capacity(chunk_groups.len());
            for key in chunk_groups {
                groups.push(chunk_group_info.get_chunk_group(key).await?);
            }
            let MakeChunkGroupResult {
                chunks,
                references,
                availability_info,
                async_loader_availability,
            } = make_chunk_group(
                groups,
                module_graph,
                ResolvedVc::upcast(self),
                availability_info,
            )
            .await?;

            let chunks = chunks.await?;

            let assets = chunks
                .iter()
                .map(|chunk| self.generate_chunk(*chunk))
                .try_join()
                .await?;

            Ok(ChunkGroupResult {
                assets: ResolvedVc::cell(assets),
                referenced_assets: OutputAssets::empty_resolved(),
                references: ResolvedVc::cell(references),
                availability_info,
                chunk_group_bootstrap_params: None,
                async_loader_availability: vec![async_loader_availability],
            }
            .cell())
        }
        .instrument(span)
        .await
    }

    #[turbo_tasks::function]
    pub async fn entry_chunk_group(
        self: ResolvedVc<Self>,
        path: FileSystemPath,
        chunk_group: ChunkGroupKey,
        module_graph: ResolvedVc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        extra_referenced_assets: Vc<OutputAssets>,
        availability_info: AvailabilityInfo,
    ) -> Result<Vc<EntryChunkGroupResult>> {
        let span = tracing::info_span!(
            "chunking",
            name = display(path.to_string_ref().await?),
            chunking_type = "entry",
        );
        async move {
            let chunk_group = module_graph
                .chunk_group_info()
                .get_chunk_group(chunk_group)
                .await?;
            let MakeChunkGroupResult {
                chunks,
                references,
                availability_info,
                async_loader_availability: _,
            } = make_chunk_group(
                smallvec![chunk_group.clone()],
                module_graph,
                ResolvedVc::upcast(self),
                availability_info,
            )
            .await?;

            let chunks = chunks.await?;

            let extra_chunks = extra_chunks.await?;
            let mut other_chunks = chunks
                .iter()
                .map(|chunk| self.generate_chunk(*chunk))
                .try_join()
                .await?;
            other_chunks.extend(extra_chunks.iter().copied());

            let module = chunk_group.entries().last().unwrap();
            let Some(module) =
                ResolvedVc::try_sidecast::<Box<dyn EcmascriptChunkPlaceable>>(module)
            else {
                bail!("last entry must be EcmascriptChunkPlaceable {:?}", module);
            };

            let evaluatable_assets = chunk_group
                .entries()
                .map(|entry| {
                    ResolvedVc::try_sidecast::<Box<dyn EvaluatableAsset>>(entry).with_context(
                        || {
                            format!(
                                "entry_chunk_group entries must be EvaluatableAssets {:?}",
                                entry
                            )
                        },
                    )
                })
                .collect::<Result<Vec<_>>>()?;

            let asset = ResolvedVc::upcast(
                EcmascriptBuildNodeEntryChunk::new(
                    path,
                    Vc::cell(other_chunks),
                    Vc::cell(evaluatable_assets),
                    *module,
                    extra_referenced_assets,
                    Vc::cell(references),
                    *module_graph,
                    *self,
                )
                .to_resolved()
                .await?,
            );

            Ok(EntryChunkGroupResult {
                asset,
                availability_info,
            }
            .cell())
        }
        .instrument(span)
        .await
    }

    #[turbo_tasks::function]
    fn evaluated_chunk_group(
        self: Vc<Self>,
        ident: Vc<AssetIdent>,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        availability_info: AvailabilityInfo,
    ) -> Vc<ChunkGroupResult> {
        self.evaluated_context().evaluated_chunk_group(
            ident,
            chunk_group,
            module_graph,
            extra_chunks,
            availability_info,
        )
    }

    #[turbo_tasks::function]
    fn chunk_item_id_strategy(&self) -> Vc<ModuleIdStrategy> {
        *self
            .module_id_strategy
            .unwrap_or_else(|| ModuleIdStrategy::default().resolved_cell())
    }

    #[turbo_tasks::function]
    async fn worker_loader_chunk_item(
        self: ResolvedVc<Self>,
        module: ResolvedVc<Box<dyn ChunkableModule>>,
        worker_type: WorkerType,
        module_graph: ResolvedVc<ModuleGraph>,
        availability_info: AvailabilityInfo,
    ) -> Result<Vc<Box<dyn ChunkItem>>> {
        Ok(
            WorkerLoaderModule::new(*module, worker_type, availability_info)
                .as_chunk_item(*module_graph, Vc::upcast(*self)),
        )
    }

    #[turbo_tasks::function]
    fn worker_loader_chunk_item_ident(
        &self,
        module: Vc<Box<dyn ChunkableModule>>,
        worker_type: WorkerType,
    ) -> Vc<AssetIdent> {
        worker_loader_asset_ident_for(module, worker_type)
    }

    #[turbo_tasks::function]
    async fn async_loader_chunk_item(
        self: Vc<Self>,
        module: Vc<Box<dyn ChunkableModule>>,
        module_graph: Vc<ModuleGraph>,
        availability_info: AvailabilityInfo,
    ) -> Result<Vc<Box<dyn ChunkItem>>> {
        let chunking_context: ResolvedVc<Box<dyn ChunkingContext>> =
            Vc::upcast::<Box<dyn ChunkingContext>>(self)
                .to_resolved()
                .await?;
        let use_manifest = self.await?.manifest_chunks
            // This guard is in place so that only javascript goes
            // this path for lazy loading dynamic imports not things like css.
            && ResolvedVc::try_downcast::<Box<dyn EcmascriptChunkPlaceable>>(
                module.to_resolved().await?,
            )
            .is_some();
        Ok(if use_manifest {
            let manifest_asset = ManifestAsyncModule::new(
                module,
                module_graph,
                *chunking_context,
                availability_info,
            )
            .to_resolved()
            .await?;
            let loader_module = ManifestLoaderModule::new(*manifest_asset);
            loader_module.as_chunk_item(module_graph, *chunking_context)
        } else {
            let module = AsyncLoaderModule::new(module, *chunking_context, availability_info);
            module.as_chunk_item(module_graph, *chunking_context)
        })
    }

    #[turbo_tasks::function]
    async fn standalone_chunk(
        self: Vc<Self>,
        chunk_item: ResolvedVc<Box<dyn ChunkItem>>,
    ) -> Result<Vc<Box<dyn OutputAsset>>> {
        let chunk_type = chunk_item.ty().await?.to_resolved().await?;
        let chunk = chunk_type
            .chunk(
                Vc::upcast(self),
                Box::new([ChunkItemOrBatchWithAsyncModuleInfo::ChunkItem(
                    ChunkItemWithAsyncModuleInfo {
                        chunk_item,
                        chunk_type,
                        module: None,
                        async_info: None,
                    },
                )]),
                Box::default(),
                Box::default(),
            )
            .to_resolved()
            .await?;
        Ok(*self.generate_chunk(chunk).await?)
    }

    #[turbo_tasks::function]
    async fn async_loader_chunk_item_ident(
        self: Vc<Self>,
        module: Vc<Box<dyn ChunkableModule>>,
    ) -> Result<Vc<AssetIdent>> {
        let use_manifest = self.await?.manifest_chunks
            // This guard is in place so that only javascript goes
            // this path for lazy loading dynamic imports not things like css.
            && ResolvedVc::try_downcast::<Box<dyn EcmascriptChunkPlaceable>>(
                module.to_resolved().await?,
            )
            .is_some();
        Ok(if use_manifest {
            ManifestLoaderModule::asset_ident_for(module)
        } else {
            AsyncLoaderModule::asset_ident_for(module)
        })
    }

    #[turbo_tasks::function]
    async fn module_export_usage(
        &self,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Vc<ModuleExportUsage>> {
        if let Some(export_usage) = self.export_usage {
            Ok(export_usage.await?.used_exports(module).await?)
        } else {
            Ok(ModuleExportUsage::unknown())
        }
    }

    #[turbo_tasks::function]
    fn unused_references(&self) -> Vc<UnusedReferences> {
        if let Some(unused_references) = self.unused_references {
            *unused_references
        } else {
            Vc::cell(Default::default())
        }
    }

    #[turbo_tasks::function]
    fn debug_ids_enabled(&self) -> Vc<bool> {
        Vc::cell(self.debug_ids)
    }

    #[turbo_tasks::function]
    fn worker_configuration_options(&self) -> Vc<WorkerConfigurationOptions> {
        WorkerConfigurationOptions {
            asset_prefix: None,
            forwarded_globals: self.worker_forwarded_globals.clone(),
        }
        .cell()
    }
}
