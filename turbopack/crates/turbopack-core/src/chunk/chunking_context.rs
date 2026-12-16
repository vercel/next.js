use anyhow::Result;
use bincode::{Decode, Encode};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use smallvec::{SmallVec, smallvec};
use turbo_rcstr::RcStr;
use turbo_tasks::{ResolvedVc, Upcast, Vc, turbobail};
use turbo_tasks_fs::FileSystemPath;
use turbo_tasks_hash::DeterministicHash;

use crate::{
    asset::{Asset, AssetContent},
    chunk::{
        ChunkItem, ChunkType, ChunkableModule, availability_info::AvailabilityInfo,
        chunk_id_strategy::ModuleIdStrategy, worker_type::WorkerType,
    },
    environment::{ChunkLoading, Environment},
    ident::AssetIdent,
    json::RcJsonRawValue,
    module::Module,
    module_graph::{
        ModuleGraph, binding_usage_info::ModuleExportUsage, chunk_group_info::ChunkGroupKey,
        module_batches::BatchingConfig, style_groups::StyleGroupsAlgorithm,
    },
    output::{
        ExpandOutputAssetsInput, OutputAsset, OutputAssets, OutputAssetsReferences,
        OutputAssetsWithReferenced, expand_output_assets,
    },
    reference::ModuleReference,
    source_map::{OptionSourceMapType, SourceMapGenerationOptions},
};

/// A marker trait for emit options that can be stored in a chunking context.
///
/// Different crates can define their own emit option types (e.g., `EcmascriptEmitOptions`,
/// `CssEmitOptions`) without requiring the core crate to depend on their specific dependencies
/// (e.g., SWC).
#[turbo_tasks::value_trait]
pub trait EmitOption {}

/// A heterogeneous list of emit options stored in a chunking context.
#[turbo_tasks::value(transparent)]
pub struct EmitOptions(Vec<ResolvedVc<Box<dyn EmitOption>>>);

/// Find a specific emit option type from the list, returning the last matching one.
///
/// Returns `None` if no matching option is found, in which case callers should use defaults.
pub async fn find_emit_option<T>(list: Vc<EmitOptions>) -> Result<Option<Vc<T>>>
where
    T: turbo_tasks::VcValueType + turbo_tasks::UpcastStrict<Box<dyn EmitOption>>,
{
    let list = list.await?;
    Ok(list
        .iter()
        .rev()
        .filter_map(|item| ResolvedVc::try_downcast_type::<T>(*item))
        .next()
        .map(|v| *v))
}

/// Suffix to append to asset URLs.
#[turbo_tasks::value(shared)]
#[derive(Debug, Clone)]
pub enum AssetSuffix {
    /// No suffix.
    None,
    /// A constant suffix to append to URLs.
    Constant(RcStr),
    /// Infer the suffix at runtime from the script src attribute.
    /// Only valid in browser runtime for chunk loading, not for static asset URL generation.
    Inferred,
    /// Read the suffix from a global variable at runtime.
    /// Used for server-side rendering where the suffix is set via `globalThis.{global_name}`.
    FromGlobal(RcStr),
}

/// URL behavior configuration for static assets.
#[turbo_tasks::value(shared)]
#[derive(Debug, Clone)]
pub struct UrlBehavior {
    pub suffix: AssetSuffix,
    /// Static suffix for contexts that cannot use dynamic JS expressions (e.g., CSS `url()`
    /// references). Must be a constant string known at build time (e.g., `?dpl=<deployment_id>`).
    pub static_suffix: ResolvedVc<Option<RcStr>>,
}

#[turbo_tasks::task_input]
#[derive(
    Debug,
    Clone,
    Copy,
    PartialEq,
    Eq,
    Hash,
    Serialize,
    Deserialize,
    DeterministicHash,
    Encode,
    Decode,
)]
pub enum ChunkGroupType {
    Entry,
    Evaluated,
}

/// For each async module of a chunk group, the availability its async loader was created with,
/// i.e. the availability passed to [`ChunkingContext::async_loader_chunk_item`]. A chunk group
/// doesn't create an async loader for a module when an available chunk group already did.
#[turbo_tasks::value(transparent, cell = "keyed")]
pub struct AsyncLoaderAvailabilityMap(
    FxHashMap<ResolvedVc<Box<dyn ChunkableModule>>, AvailabilityInfo>,
);

#[turbo_tasks::value(shared)]
#[derive(Clone)]
pub struct ChunkGroupResult {
    pub assets: ResolvedVc<OutputAssets>,
    pub referenced_assets: ResolvedVc<OutputAssets>,
    pub references: ResolvedVc<OutputAssetsReferences>,
    pub availability_info: AvailabilityInfo,
    pub chunk_group_bootstrap_params: Option<RcJsonRawValue>,
    /// The availability of the async loaders created by the chunk groups this result consists of,
    /// one keyed map per chunk group, in the order the chunk groups are loaded (see
    /// [`ChunkGroupResult::concatenate`]). It has one entry per concatenated chunk group. The maps
    /// aren't merged: concatenation only copies the references, while merging would read and copy
    /// every entry of every map for each concatenated result.
    pub async_loader_availability: Vec<ResolvedVc<AsyncLoaderAvailabilityMap>>,
}

impl ChunkGroupResult {
    pub fn empty() -> Vc<Self> {
        ChunkGroupResult {
            assets: ResolvedVc::cell(vec![]),
            referenced_assets: ResolvedVc::cell(vec![]),
            references: ResolvedVc::cell(vec![]),
            availability_info: AvailabilityInfo::root(),
            chunk_group_bootstrap_params: None,
            async_loader_availability: vec![],
        }
        .cell()
    }

    pub fn empty_resolved() -> ResolvedVc<Self> {
        ChunkGroupResult {
            assets: ResolvedVc::cell(vec![]),
            referenced_assets: ResolvedVc::cell(vec![]),
            references: ResolvedVc::cell(vec![]),
            availability_info: AvailabilityInfo::root(),
            chunk_group_bootstrap_params: None,
            async_loader_availability: vec![],
        }
        .resolved_cell()
    }

    /// The availability the async loader of `module` was created with by this result's chunk
    /// groups, so that a loader for `module` with exactly the chunks they load at runtime can be
    /// created elsewhere (e.g. for a manifest). `None` when none of them created one: the loader
    /// was then created by another chunk group (e.g. an available one, or the async chunk group of
    /// a module they load), or the caller's module graph and this result are momentarily out of
    /// sync during recomputation.
    ///
    /// The first chunk group, in load order, that created an async loader for `module` wins.
    /// Usually only one did: a chunk group doesn't create an async loader that an available chunk
    /// group already created. But a later chunk group doesn't always see an earlier one as
    /// available, so several can create one. All of these loaders share one module id, and the
    /// runtime keeps the first module factory registered for an id, so the loader of the first
    /// chunk group loaded is the one used.
    pub async fn find_async_loader_availability_info(
        &self,
        module: ResolvedVc<Box<dyn ChunkableModule>>,
    ) -> Result<Option<AvailabilityInfo>> {
        for chunk_group in &self.async_loader_availability {
            if let Some(availability_info) = chunk_group.get(&module).await? {
                return Ok(Some(*availability_info));
            }
        }
        Ok(None)
    }
}

#[turbo_tasks::value(transparent)]
pub struct OptionChunkGroupResult(Option<ResolvedVc<ChunkGroupResult>>);

#[turbo_tasks::value_impl]
impl ChunkGroupResult {
    #[turbo_tasks::function]
    pub fn output_assets_with_referenced(&self) -> Vc<OutputAssetsWithReferenced> {
        OutputAssetsWithReferenced {
            assets: self.assets,
            referenced_assets: self.referenced_assets,
            references: self.references,
        }
        .cell()
    }

    #[turbo_tasks::function]
    pub async fn concatenate(&self, next: Vc<Self>) -> Result<Vc<Self>> {
        let next = next.await?;
        Ok(ChunkGroupResult {
            assets: self.assets.concatenate(*next.assets).to_resolved().await?,
            referenced_assets: self
                .referenced_assets
                .concatenate(*next.referenced_assets)
                .to_resolved()
                .await?,
            references: self
                .references
                .concatenate(*next.references)
                .to_resolved()
                .await?,
            availability_info: next.availability_info,
            chunk_group_bootstrap_params: next.chunk_group_bootstrap_params.clone(),
            async_loader_availability: self
                .async_loader_availability
                .iter()
                .chain(&next.async_loader_availability)
                .copied()
                .collect(),
        }
        .cell())
    }

    #[turbo_tasks::function]
    pub async fn all_assets(&self) -> Result<Vc<OutputAssets>> {
        Ok(Vc::cell(
            expand_output_assets(
                self.assets
                    .await?
                    .into_iter()
                    .chain(self.referenced_assets.await?)
                    .map(ExpandOutputAssetsInput::Asset)
                    .chain(
                        self.references
                            .await?
                            .into_iter()
                            .map(ExpandOutputAssetsInput::Reference),
                    ),
                false,
            )
            .await?,
        ))
    }

    /// Returns only primary asset entries. Doesn't expand OutputAssets. Doesn't return referenced
    /// assets.
    #[turbo_tasks::function]
    pub fn primary_assets(&self) -> Vc<OutputAssets> {
        *self.assets
    }

    #[turbo_tasks::function]
    pub async fn referenced_assets(&self) -> Result<Vc<OutputAssets>> {
        Ok(Vc::cell(
            expand_output_assets(
                self.referenced_assets
                    .await?
                    .into_iter()
                    .map(ExpandOutputAssetsInput::Asset)
                    .chain(
                        self.references
                            .await?
                            .into_iter()
                            .map(ExpandOutputAssetsInput::Reference),
                    ),
                false,
            )
            .await?,
        ))
    }
}

#[turbo_tasks::value(shared)]
pub struct EntryChunkGroupResult {
    pub asset: ResolvedVc<Box<dyn OutputAsset>>,
    pub availability_info: AvailabilityInfo,
}

#[turbo_tasks::task_input]
#[derive(Default, Debug, Clone, PartialEq, Eq, Hash, Encode, Decode)]
pub struct ChunkingConfig {
    /// Try to avoid creating more than 1 chunk smaller than this size.
    /// It merges multiple small chunks into bigger ones to avoid that.
    pub min_chunk_size: usize,

    /// Try to avoid creating more than this number of chunks per group.
    /// It merges multiple chunks into bigger ones to avoid that.
    pub max_chunk_count_per_group: usize,

    /// Never merges chunks bigger than this size with other chunks.
    /// This makes sure that code in big chunks is not duplicated in multiple chunks.
    /// `0` means no limit. When `max_chunk_size` is set, this is limited to `max_chunk_size` (see
    /// [`ChunkingConfig::normalized`]).
    pub max_merge_chunk_size: usize,

    /// Best-effort upper bound on the estimated size of a chunk. `0` disables the limit. Not used
    /// for style chunk types.
    ///
    /// Merging never creates chunks bigger than this size, and chunks bigger than this size are
    /// never merged. Chunks that are too big on their own are split deterministically (by sorting
    /// their chunk items by module identifier) into chunks that are not bigger than this size,
    /// preferring chunks of at least `min_chunk_size`. To stay below the limit, chunks may be
    /// smaller than `min_chunk_size` and there may be more chunks than
    /// `max_chunk_count_per_group`. Only a single chunk item bigger than this size can still
    /// produce a bigger chunk.
    ///
    /// This is raised to at least `3 * min_chunk_size` (see [`ChunkingConfig::normalized`]).
    pub max_chunk_size: usize,

    /// When enabled, a merged chunk also emits its constituent component chunks (referenced,
    /// loaded on demand) so the runtime can fetch an individual component chunk instead of the
    /// whole merged chunk when it is already cached.
    pub generate_component_chunks: bool,

    /// Minimum size for a component chunk to be emitted on its own when
    /// `generate_component_chunks` is enabled. Component chunks smaller than this are folded
    /// into a single remainder component chunk.
    pub min_component_chunk_size: usize,

    /// Selects the algorithm used to compute
    /// [`crate::module_graph::style_groups::StyleGroups`]. Only consulted for the CSS chunk
    /// type.
    pub style_groups_algorithm: StyleGroupsAlgorithm,

    /// First-page-load priority as an integer percentage (`0..=100`), or `None` to use the
    /// default. Used by the production chunker's merge heuristics.
    pub first_page_load_priority: Option<u32>,

    /// Priority boost as an integer percentage (e.g. `150` for a 1.5x boost), or `None` to use the
    /// default. Used by the production chunker's merge heuristics.
    pub priority_boost_percent: Option<u32>,

    /// Estimated request cost in bytes, or `None` to use the default. Used by the production
    /// chunker's merge heuristics.
    pub request_cost: Option<u64>,

    #[allow(dead_code)]
    pub placeholder_for_future_extensions: (),
}

#[turbo_tasks::value(transparent)]
pub struct ChunkingConfigs(FxHashMap<ResolvedVc<Box<dyn ChunkType>>, ChunkingConfig>);

impl ChunkingConfig {
    /// Returns this config with consistent size limits. When `max_chunk_size` is set (not `0`):
    ///
    /// 1. `max_chunk_size` is raised to `3 * min_chunk_size` if it is smaller, so that chunks can
    ///    be split into chunks of at least `min_chunk_size`.
    /// 2. `max_merge_chunk_size` is lowered to `max_chunk_size` if it is bigger or `0` (no limit),
    ///    since chunks bigger than `max_chunk_size` are never merged anyway.
    ///
    /// The production chunking algorithm always uses the normalized config. Compare with the
    /// original config to find out whether anything was adjusted.
    pub fn normalized(&self) -> Self {
        let mut config = self.clone();
        if config.max_chunk_size != 0 {
            config.max_chunk_size = config
                .max_chunk_size
                .max(config.min_chunk_size.saturating_mul(3));
            if config.max_merge_chunk_size == 0
                || config.max_merge_chunk_size > config.max_chunk_size
            {
                config.max_merge_chunk_size = config.max_chunk_size;
            }
        }
        config
    }
}

/// turbopack-browser needs to know the original
/// source of the hmr chunk list to properly map to a
/// EcmascriptDevChunkListSource and provide the correct
/// updates. This maps one to one with that.
/// We could consider lifting EcmascriptDevChunkListSource to
/// core instead if this grows. Or using this type in browser instead.
#[turbo_tasks::task_input]
#[derive(Eq, PartialEq, Debug, Clone, Copy, Hash, Serialize, Deserialize, Encode, Decode)]
pub enum HmrChunkListSource {
    Entry,
    Dynamic,
}

#[turbo_tasks::value(shared)]
#[derive(Debug, Clone, Copy, Hash, Default, Deserialize)]
pub enum SourceMapSourceType {
    AbsoluteFileUri,
    RelativeUri,
    #[default]
    TurbopackUri,
}

/// How async chunk groups (the chunk groups that `import()` loads) are created when they are
/// reached through other async chunk groups.
#[turbo_tasks::value(shared, operation, task_input)]
#[derive(Debug, Clone, Copy, Hash, Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AsyncChunkingMode {
    /// Only one level of async chunk groups per entry: a nested async chunk group is created with
    /// the availability of the entry, so a nested `import()` may load modules that are already
    /// loaded. Fast to compute.
    #[default]
    Flat,
    /// Every async chunk group is a new availability boundary: a nested async chunk group leaves
    /// out everything its parents have loaded, so each path through `import()`s can get its own
    /// async chunk groups and an `import()` loads only what it needs. Requires computing all
    /// possible paths, which can lead to many combinations.
    Nested,
    /// Usually one async chunk group per `import()` target, shared by all parents: it is created
    /// with the chunk groups that are loaded on every path to it (see
    /// [`crate::chunk::availability_info::AvailabilityInfo::guaranteed_for_async_loader`]), so an
    /// `import()` may load modules that are already loaded on some paths. Much cheaper to compute
    /// than [`AsyncChunkingMode::Nested`]. Some targets still get the availability of their
    /// parent (see `guaranteed_for_async_loader`), and async chunk groups in a cycle get two
    /// variants when chunk paths are content hashes (see
    /// [`crate::chunk::availability_info::AvailabilityInfo::in_async_cycle`]).
    Single,
}

impl AsyncChunkingMode {
    /// Whether async chunk groups are availability boundaries, i.e. nested async chunk groups
    /// leave out the modules their parents have loaded.
    pub fn is_nested_availability(self) -> bool {
        matches!(self, AsyncChunkingMode::Nested | AsyncChunkingMode::Single)
    }
}

#[turbo_tasks::value(transparent, cell = "keyed")]
#[allow(clippy::type_complexity)]
/// For each reference, the targets it resolves to that were dropped as unused. One reference can
/// resolve to several targets, which are dropped independently.
pub struct UnusedReferences(
    FxHashMap<ResolvedVc<Box<dyn ModuleReference>>, FxHashSet<ResolvedVc<Box<dyn Module>>>>,
);

#[turbo_tasks::value(shared)]
#[derive(Debug, Clone, Default)]
pub struct WorkerConfigurationOptions {
    /// The worker base-path override. When `Some`, takes precedence over
    /// `chunk_base_path` for the worker entrypoint URL and the module chunks
    /// loaded inside the worker.
    pub asset_prefix: Option<RcStr>,
    /// The list of global variable names to forward to workers. These globals
    /// are read from `globalThis` at worker creation time and passed to the
    /// worker via URL params.
    pub forwarded_globals: Vec<RcStr>,
}

/// A context for the chunking that influences the way chunks are created
#[turbo_tasks::value_trait]
pub trait ChunkingContext {
    #[turbo_tasks::function]
    async fn source_map_generation_options(
        self: Vc<Self>,
    ) -> Result<Vc<SourceMapGenerationOptions>> {
        Ok(SourceMapGenerationOptions::from_emitted(*self.emitted_source_map_type().await?).cell())
    }
    #[turbo_tasks::function]
    fn emitted_source_map_type(self: Vc<Self>) -> Vc<OptionSourceMapType>;
    #[turbo_tasks::function]
    fn name(self: Vc<Self>) -> Vc<RcStr>;
    #[turbo_tasks::function]
    fn source_map_source_type(self: Vc<Self>) -> Vc<SourceMapSourceType>;
    /// The root path of the project
    #[turbo_tasks::function]
    fn root_path(self: Vc<Self>) -> Vc<FileSystemPath>;
    /// The output root path in the output filesystem
    #[turbo_tasks::function]
    fn output_root(self: Vc<Self>) -> Vc<FileSystemPath>;
    /// A relative path how to reach the root path from the output root. This is used to compute
    /// original paths at runtime relative to the output files. e. g. import.meta.url needs that.
    #[turbo_tasks::function]
    fn output_root_to_root_path(self: Vc<Self>) -> Vc<RcStr>;

    // TODO remove this, a chunking context should not be bound to a specific
    // environment since this can change due to transitions in the module graph
    #[turbo_tasks::function]
    fn environment(self: Vc<Self>) -> Vc<Environment>;

    /// The path to the folder where all chunks are placed. This can be used to compute relative
    /// paths.
    #[turbo_tasks::function]
    fn chunk_root_path(self: Vc<Self>) -> Vc<FileSystemPath>;

    #[turbo_tasks::function]
    fn chunk_loading(self: Vc<Self>) -> Vc<ChunkLoading> {
        self.environment().chunk_loading()
    }

    // TODO(alexkirsz) Remove this from the chunking context. This should be at the
    // discretion of chunking context implementors. However, we currently use this
    // in a couple of places in `turbopack-css`, so we need to remove that
    // dependency first.
    #[turbo_tasks::function]
    fn chunk_path(
        self: Vc<Self>,
        asset: Option<Vc<Box<dyn Asset>>>,
        ident: Vc<AssetIdent>,
        content_hashing_prefix: Option<RcStr>,
        extension: RcStr,
    ) -> Vc<FileSystemPath>;

    /// Reference Source Map Assets for chunks
    #[turbo_tasks::function]
    fn reference_chunk_source_maps(self: Vc<Self>, chunk: Vc<Box<dyn OutputAsset>>) -> Vc<bool>;

    /// Returns a URL (relative or absolute, depending on the asset prefix) to
    /// the static asset based on its `ident`.
    /// The `tag` is an arbitrary string that can be used to distinguish
    /// different usages of the same asset (e.g. different base paths).
    #[turbo_tasks::function]
    fn asset_url(self: Vc<Self>, ident: FileSystemPath, tag: Option<RcStr>) -> Result<Vc<RcStr>>;

    #[turbo_tasks::function]
    fn service_worker_scope_base_path(self: Vc<Self>) -> Vc<RcStr> {
        Vc::cell(RcStr::default())
    }

    #[turbo_tasks::function]
    fn asset_path(
        self: Vc<Self>,
        content: Vc<AssetContent>,
        original_asset_ident: Vc<AssetIdent>,
        tag: Option<RcStr>,
    ) -> Vc<FileSystemPath>;

    /// Returns the URL behavior for a given tag.
    /// This determines how asset URLs are suffixed (e.g., for deployment IDs).
    #[turbo_tasks::function]
    fn url_behavior(self: Vc<Self>, _tag: Option<RcStr>) -> Vc<UrlBehavior> {
        UrlBehavior {
            suffix: AssetSuffix::Inferred,
            static_suffix: ResolvedVc::cell(None),
        }
        .cell()
    }

    #[turbo_tasks::function]
    fn chunking_configs(self: Vc<Self>) -> Vc<ChunkingConfigs> {
        Vc::cell(Default::default())
    }

    #[turbo_tasks::function]
    fn batching_config(self: Vc<Self>) -> Vc<BatchingConfig> {
        BatchingConfig::new(BatchingConfig {
            ..Default::default()
        })
    }

    /// How async chunk groups are created when they are reached through other async chunk groups.
    /// See [`AsyncChunkingMode`].
    #[turbo_tasks::function]
    fn async_chunking_mode(self: Vc<Self>) -> Vc<AsyncChunkingMode> {
        AsyncChunkingMode::Flat.cell()
    }

    /// Whether async modules should create an new availability boundary and therefore nested async
    /// modules include less modules ([`AsyncChunkingMode::Nested`] and
    /// [`AsyncChunkingMode::Single`]).
    #[turbo_tasks::function]
    async fn is_nested_async_availability_enabled(self: Vc<Self>) -> Result<Vc<bool>> {
        Ok(Vc::cell(
            self.async_chunking_mode().await?.is_nested_availability(),
        ))
    }

    /// Whether async loaders are created with the availability that is loaded on every path to
    /// their async chunk group, instead of the availability of the chunk group that creates them
    /// (see [`crate::chunk::availability_info::AvailabilityInfo::guaranteed_for_async_loader`]).
    /// Every parent then shares one async chunk group per module, so nested availability no longer
    /// multiplies the async chunk groups ([`AsyncChunkingMode::Single`]).
    #[turbo_tasks::function]
    async fn is_guaranteed_async_loader_availability_enabled(self: Vc<Self>) -> Result<Vc<bool>> {
        Ok(Vc::cell(matches!(
            *self.async_chunking_mode().await?,
            AsyncChunkingMode::Single
        )))
    }

    /// Whether chunk paths are hashes of the chunk content. Async loaders embed the paths of the
    /// chunks they load, so an async loader that ends up in the chunks it loads (directly or
    /// through other async loaders) would make a chunk's path depend on itself.
    #[turbo_tasks::function]
    fn is_chunk_content_hashing_enabled(self: Vc<Self>) -> Vc<bool> {
        Vc::cell(false)
    }

    /// Whether async chunk groups that are part of a cycle of async chunk groups are created in
    /// two variants, so that no chunk path depends on itself (see
    /// [`crate::chunk::availability_info::AvailabilityInfo::in_async_cycle`]). Needed with chunk
    /// content hashing, unless [`AsyncChunkingMode::Nested`] already ends every cycle by making
    /// the modules of the parents available.
    #[turbo_tasks::function]
    async fn is_async_cycle_variants_enabled(self: Vc<Self>) -> Result<Vc<bool>> {
        Ok(Vc::cell(
            *self.is_chunk_content_hashing_enabled().await?
                && !matches!(
                    *self.async_chunking_mode().await?,
                    AsyncChunkingMode::Nested
                ),
        ))
    }

    /// Whether to use `MergeableModule` to merge modules if possible.
    #[turbo_tasks::function]
    fn is_module_merging_enabled(self: Vc<Self>) -> Vc<bool> {
        Vc::cell(false)
    }

    /// Whether to include information about the content of the chunk into the runtime, to allow
    /// more incremental loading of individual chunk items.
    #[turbo_tasks::function]
    fn is_dynamic_chunk_content_loading_enabled(self: Vc<Self>) -> Vc<bool> {
        Vc::cell(false)
    }

    /// Returns the list of emit options for this chunking context.
    ///
    /// Emit options allow crate-specific configuration (e.g., SWC minify options,
    /// CSS minification settings) without requiring turbopack-core to depend on those crates.
    /// Consumers fall back to their defaults when no option of the requested type is present.
    #[turbo_tasks::function]
    fn emit_options(self: Vc<Self>) -> Vc<EmitOptions>;

    #[turbo_tasks::function]
    fn should_use_absolute_url_references(self: Vc<Self>) -> Vc<bool> {
        Vc::cell(false)
    }

    #[turbo_tasks::function]
    fn async_loader_chunk_item(
        &self,
        module: Vc<Box<dyn ChunkableModule>>,
        module_graph: Vc<ModuleGraph>,
        availability_info: AvailabilityInfo,
    ) -> Vc<Box<dyn ChunkItem>>;
    #[turbo_tasks::function]
    fn async_loader_chunk_item_ident(&self, module: Vc<Box<dyn ChunkableModule>>)
    -> Vc<AssetIdent>;

    /// Places a synthesized chunk item into a standalone output chunk without module graph
    /// traversal.
    #[turbo_tasks::function]
    fn standalone_chunk(
        self: Vc<Self>,
        chunk_item: ResolvedVc<Box<dyn ChunkItem>>,
    ) -> Vc<Box<dyn OutputAsset>>;

    /// Creates a worker loader chunk item for the worker's entry module.
    ///
    /// The referring module references the `createWorker` helper and passes its exported
    /// function to this loader at runtime. The loader only needs the worker entry and the
    /// provided availability info so self-referencing workers unroll like async imports.
    #[turbo_tasks::function]
    async fn worker_loader_chunk_item(
        self: Vc<Self>,
        module: ResolvedVc<Box<dyn ChunkableModule>>,
        worker_type: WorkerType,
        module_graph: ResolvedVc<ModuleGraph>,
        availability_info: AvailabilityInfo,
    ) -> Result<Vc<Box<dyn ChunkItem>>>;

    /// The ident (and therefore module id) of the worker loader chunk item for `module`.
    ///
    /// Mirrors [`Self::async_loader_chunk_item_ident`]: the `new Worker(...)` codegen needs the
    /// loader's id while building the module graph, long before the loader itself exists.
    #[turbo_tasks::function]
    fn worker_loader_chunk_item_ident(
        &self,
        module: Vc<Box<dyn ChunkableModule>>,
        worker_type: WorkerType,
    ) -> Vc<AssetIdent>;

    /// Chunks the chunk groups identified by `chunk_groups` together as one chunk group, in a
    /// single task.
    ///
    /// The groups must be registered in `module_graph`'s
    /// [`ChunkGroupInfo`](crate::module_graph::chunk_group_info::ChunkGroupInfo); their contents
    /// (e.g. the entries of a merged group) are looked up there, so callers only name the groups.
    /// The modules of all groups are collected once each and chunked together, and the resulting
    /// availability includes every group. `chunk_groups` must not be empty.
    #[turbo_tasks::function]
    fn chunk_group(
        self: Vc<Self>,
        ident: Vc<AssetIdent>,
        chunk_groups: SmallVec<[ChunkGroupKey; 1]>,
        module_graph: Vc<ModuleGraph>,
        availability_info: AvailabilityInfo,
    ) -> Vc<ChunkGroupResult>;

    /// Like [`Self::chunk_group`] for a single `chunk_group`, but additionally produces an
    /// evaluate chunk (and, in dev, a chunk-list register chunk) that bootstraps and runs
    /// `chunk_group`'s entries.
    ///
    /// `extra_chunks` are not part of this chunk group's module graph, but they
    /// are loaded alongside the entries (and tracked in the chunk-list register
    /// chunk for HMR) — used to extend the entry's HMR-tracked chunks with
    /// chunks computed elsewhere (e.g. app-router client references).
    #[turbo_tasks::function]
    fn evaluated_chunk_group(
        self: Vc<Self>,
        ident: Vc<AssetIdent>,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        availability_info: AvailabilityInfo,
    ) -> Vc<ChunkGroupResult>;

    /// In development, produces a standalone HMR chunk-list register chunk
    /// that tracks `chunks` for hot-module-replacement without producing an
    /// evaluate chunk. Returns `None` (empty vec) outside dev or when HMR is
    /// disabled. Used to register a page-specific chunk list that covers
    /// client-reference chunks built outside the shared module graph.
    #[turbo_tasks::function]
    fn hmr_chunk_list(
        self: Vc<Self>,
        _ident: Vc<AssetIdent>,
        _chunks: Vc<OutputAssets>,
        _source: HmrChunkListSource,
    ) -> Vc<OutputAssets> {
        OutputAssets::empty()
    }

    /// Generates an output chunk that:
    /// * loads the given extra_chunks in addition to the generated chunks; and
    /// * evaluates the given assets; and
    /// * exports the result of evaluating the last module as a CommonJS default export.
    #[turbo_tasks::function]
    fn entry_chunk_group(
        self: Vc<Self>,
        path: FileSystemPath,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        extra_referenced_assets: Vc<OutputAssets>,
        availability_info: AvailabilityInfo,
    ) -> Result<Vc<EntryChunkGroupResult>>;

    #[turbo_tasks::function]
    async fn chunk_item_id_strategy(self: Vc<Self>) -> Result<Vc<ModuleIdStrategy>>;

    #[turbo_tasks::function]
    async fn module_export_usage(
        self: Vc<Self>,
        module: Vc<Box<dyn Module>>,
    ) -> Result<Vc<ModuleExportUsage>>;

    #[turbo_tasks::function]
    async fn unused_references(self: Vc<Self>) -> Result<Vc<UnusedReferences>>;

    /// Returns whether debug IDs are enabled for this chunking context.
    #[turbo_tasks::function]
    fn debug_ids_enabled(self: Vc<Self>) -> Vc<bool>;

    /// Returns the worker-related configuration: the base-path override and the
    /// list of globals to forward to workers.
    #[turbo_tasks::function]
    fn worker_configuration_options(self: Vc<Self>) -> Vc<WorkerConfigurationOptions> {
        WorkerConfigurationOptions::default().cell()
    }

    /// Returns the worker entrypoint for this chunking context.
    #[turbo_tasks::function]
    async fn worker_entrypoint(self: Vc<Self>) -> Result<Vc<Box<dyn OutputAsset>>> {
        turbobail!("Worker entrypoint is not supported by {}", self.name());
    }
}
pub trait ChunkingContextExt {
    fn root_chunk_group(
        self: Vc<Self>,
        ident: Vc<AssetIdent>,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
    ) -> Vc<ChunkGroupResult>
    where
        Self: Send;

    fn root_chunk_group_assets(
        self: Vc<Self>,
        ident: Vc<AssetIdent>,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
    ) -> Vc<OutputAssetsWithReferenced>
    where
        Self: Send;

    fn evaluated_chunk_group_assets(
        self: Vc<Self>,
        ident: Vc<AssetIdent>,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        availability_info: AvailabilityInfo,
    ) -> Vc<OutputAssetsWithReferenced>
    where
        Self: Send;

    fn entry_chunk_group_asset(
        self: Vc<Self>,
        path: FileSystemPath,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        extra_referenced_assets: Vc<OutputAssets>,
        availability_info: AvailabilityInfo,
    ) -> Vc<Box<dyn OutputAsset>>
    where
        Self: Send;

    fn root_entry_chunk_group(
        self: Vc<Self>,
        path: FileSystemPath,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        extra_referenced_assets: Vc<OutputAssets>,
    ) -> Vc<EntryChunkGroupResult>
    where
        Self: Send;

    fn root_entry_chunk_group_asset(
        self: Vc<Self>,
        path: FileSystemPath,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        extra_referenced_assets: Vc<OutputAssets>,
    ) -> Vc<Box<dyn OutputAsset>>
    where
        Self: Send;

    fn chunk_group_assets(
        self: Vc<Self>,
        ident: Vc<AssetIdent>,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        availability_info: AvailabilityInfo,
    ) -> Vc<OutputAssetsWithReferenced>
    where
        Self: Send;

    /// Computes the relative path from the chunk output root to the project root.
    ///
    /// This is used to compute relative paths for source maps in certain configurations.
    fn relative_path_from_chunk_root_to_project_root(self: Vc<Self>) -> Vc<RcStr>
    where
        Self: Send;
}

impl<T: ChunkingContext + Send + Upcast<Box<dyn ChunkingContext>>> ChunkingContextExt for T {
    fn root_chunk_group(
        self: Vc<Self>,
        ident: Vc<AssetIdent>,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
    ) -> Vc<ChunkGroupResult> {
        self.chunk_group(
            ident,
            smallvec![chunk_group],
            module_graph,
            AvailabilityInfo::root(),
        )
    }

    fn root_chunk_group_assets(
        self: Vc<Self>,
        ident: Vc<AssetIdent>,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
    ) -> Vc<OutputAssetsWithReferenced> {
        root_chunk_group_assets(
            Vc::upcast_non_strict(self),
            ident,
            chunk_group,
            module_graph,
        )
    }

    fn evaluated_chunk_group_assets(
        self: Vc<Self>,
        ident: Vc<AssetIdent>,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        availability_info: AvailabilityInfo,
    ) -> Vc<OutputAssetsWithReferenced> {
        evaluated_chunk_group_assets(
            Vc::upcast_non_strict(self),
            ident,
            chunk_group,
            module_graph,
            extra_chunks,
            availability_info,
        )
    }

    fn entry_chunk_group_asset(
        self: Vc<Self>,
        path: FileSystemPath,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        extra_referenced_assets: Vc<OutputAssets>,
        availability_info: AvailabilityInfo,
    ) -> Vc<Box<dyn OutputAsset>> {
        entry_chunk_group_asset(
            Vc::upcast_non_strict(self),
            path,
            chunk_group,
            module_graph,
            extra_chunks,
            extra_referenced_assets,
            availability_info,
        )
    }

    fn root_entry_chunk_group(
        self: Vc<Self>,
        path: FileSystemPath,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        extra_referenced_assets: Vc<OutputAssets>,
    ) -> Vc<EntryChunkGroupResult> {
        self.entry_chunk_group(
            path,
            chunk_group,
            module_graph,
            extra_chunks,
            extra_referenced_assets,
            AvailabilityInfo::root(),
        )
    }

    fn root_entry_chunk_group_asset(
        self: Vc<Self>,
        path: FileSystemPath,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        extra_chunks: Vc<OutputAssets>,
        extra_referenced_assets: Vc<OutputAssets>,
    ) -> Vc<Box<dyn OutputAsset>> {
        entry_chunk_group_asset(
            Vc::upcast_non_strict(self),
            path,
            chunk_group,
            module_graph,
            extra_chunks,
            extra_referenced_assets,
            AvailabilityInfo::root(),
        )
    }

    fn chunk_group_assets(
        self: Vc<Self>,
        ident: Vc<AssetIdent>,
        chunk_group: ChunkGroupKey,
        module_graph: Vc<ModuleGraph>,
        availability_info: AvailabilityInfo,
    ) -> Vc<OutputAssetsWithReferenced> {
        chunk_group_assets(
            Vc::upcast_non_strict(self),
            ident,
            chunk_group,
            module_graph,
            availability_info,
        )
    }

    fn relative_path_from_chunk_root_to_project_root(self: Vc<Self>) -> Vc<RcStr> {
        relative_path_from_chunk_root_to_project_root(Vc::upcast_non_strict(self))
    }
}

#[turbo_tasks::function]
async fn relative_path_from_chunk_root_to_project_root(
    chunking_context: Vc<Box<dyn ChunkingContext>>,
) -> Result<Vc<RcStr>> {
    // Example,
    //   project root: /project/root
    //   output root: /project/root/dist
    //   chunk root path: /project/root/dist/ssr/chunks
    //   output_root_to_chunk_root: ../
    //
    // Example2,
    //   project root: /project/root
    //   output root: /project/out
    //   chunk root path: /project/out/ssr/chunks
    //   output_root_to_chunk_root: ../root
    //
    // From that we want to return  ../../../root to get from a path in `chunks` to a path in the
    // project root.

    let chunk_root_path = chunking_context.chunk_root_path().await?;
    let output_root = chunking_context.output_root().await?;
    let chunk_to_output_root = chunk_root_path.get_relative_path_to(&output_root);
    let Some(chunk_to_output_root) = chunk_to_output_root else {
        turbobail!(
            "expected chunk_root_path: {} to be inside of output_root: {}",
            chunking_context.chunk_root_path(),
            chunking_context.output_root()
        );
    };
    let output_root_to_chunk_root_path = chunking_context.output_root_to_root_path().await?;

    // Note we cannot use `normalize_path` here since it rejects paths that start with `../`
    Ok(Vc::cell(
        format!(
            "{}/{}",
            chunk_to_output_root, output_root_to_chunk_root_path
        )
        .into(),
    ))
}

#[turbo_tasks::function]
fn root_chunk_group_assets(
    chunking_context: Vc<Box<dyn ChunkingContext>>,
    ident: Vc<AssetIdent>,
    chunk_group: ChunkGroupKey,
    module_graph: Vc<ModuleGraph>,
) -> Vc<OutputAssetsWithReferenced> {
    chunking_context
        .root_chunk_group(ident, chunk_group, module_graph)
        .output_assets_with_referenced()
}

#[turbo_tasks::function]
fn evaluated_chunk_group_assets(
    chunking_context: Vc<Box<dyn ChunkingContext>>,
    ident: Vc<AssetIdent>,
    chunk_group: ChunkGroupKey,
    module_graph: Vc<ModuleGraph>,
    extra_chunks: Vc<OutputAssets>,
    availability_info: AvailabilityInfo,
) -> Vc<OutputAssetsWithReferenced> {
    chunking_context
        .evaluated_chunk_group(
            ident,
            chunk_group,
            module_graph,
            extra_chunks,
            availability_info,
        )
        .output_assets_with_referenced()
}

#[turbo_tasks::function]
async fn entry_chunk_group_asset(
    chunking_context: Vc<Box<dyn ChunkingContext>>,
    path: FileSystemPath,
    chunk_group: ChunkGroupKey,
    module_graph: Vc<ModuleGraph>,
    extra_chunks: Vc<OutputAssets>,
    extra_referenced_assets: Vc<OutputAssets>,
    availability_info: AvailabilityInfo,
) -> Result<Vc<Box<dyn OutputAsset>>> {
    Ok(*chunking_context
        .entry_chunk_group(
            path,
            chunk_group,
            module_graph,
            extra_chunks,
            extra_referenced_assets,
            availability_info,
        )
        .await?
        .asset)
}

#[turbo_tasks::function]
fn chunk_group_assets(
    chunking_context: Vc<Box<dyn ChunkingContext>>,
    ident: Vc<AssetIdent>,
    chunk_group: ChunkGroupKey,
    module_graph: Vc<ModuleGraph>,
    availability_info: AvailabilityInfo,
) -> Vc<OutputAssetsWithReferenced> {
    chunking_context
        .chunk_group(
            ident,
            smallvec![chunk_group],
            module_graph,
            availability_info,
        )
        .output_assets_with_referenced()
}

#[cfg(test)]
mod tests {
    use super::ChunkingConfig;

    fn config(min: usize, merge: usize, max: usize) -> ChunkingConfig {
        ChunkingConfig {
            min_chunk_size: min,
            max_merge_chunk_size: merge,
            max_chunk_size: max,
            ..Default::default()
        }
    }

    fn limits(config: &ChunkingConfig) -> (usize, usize, usize) {
        (
            config.min_chunk_size,
            config.max_merge_chunk_size,
            config.max_chunk_size,
        )
    }

    #[test]
    fn normalized_keeps_valid_configs() {
        let valid = config(50_000, 200_000, 1_000_000);
        assert_eq!(valid.normalized(), valid);
        // Exactly at the limits.
        let valid = config(100, 300, 300);
        assert_eq!(valid.normalized(), valid);
    }

    #[test]
    fn normalized_ignores_disabled_max_chunk_size() {
        let disabled = config(50_000, 0, 0);
        assert_eq!(disabled.normalized(), disabled);
        let disabled = config(50_000, 200_000, 0);
        assert_eq!(disabled.normalized(), disabled);
    }

    #[test]
    fn normalized_raises_max_chunk_size() {
        assert_eq!(limits(&config(100, 200, 200).normalized()), (100, 200, 300));
    }

    #[test]
    fn normalized_lowers_max_merge_chunk_size() {
        assert_eq!(limits(&config(10, 500, 200).normalized()), (10, 200, 200));
        // `0` means no limit, which is bigger than any `max_chunk_size`.
        assert_eq!(limits(&config(10, 0, 200).normalized()), (10, 200, 200));
    }

    #[test]
    fn normalized_lowers_max_merge_chunk_size_to_raised_max_chunk_size() {
        assert_eq!(
            limits(&config(100, 1_000, 200).normalized()),
            (100, 300, 300)
        );
    }
}
