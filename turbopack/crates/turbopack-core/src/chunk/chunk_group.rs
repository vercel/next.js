use std::sync::atomic::AtomicBool;

use anyhow::{Context, Result, bail};
use bincode::{Decode, Encode};
use rustc_hash::{FxHashMap, FxHashSet};
use smallvec::SmallVec;
use turbo_rcstr::rcstr;
use turbo_tasks::{
    FxIndexSet, JoinIterExt, OrderedAutoSet, ResolvedVc, TryFlatJoinIterExt, TryJoinIterExt, Vc,
};

use super::{
    ChunkItem, ChunkItemWithAsyncModuleInfo, ChunkingContext, availability_info::AvailabilityInfo,
    chunking::make_chunks,
};
use crate::{
    chunk::{
        AsyncLoaderAvailabilityMap, ChunkGroupContent, ChunkGroupContentInner, ChunkableModule,
        ChunkingType, Chunks,
        chunk_item_batch::{ChunkItemBatchGroup, ChunkItemOrBatchWithAsyncModuleInfo},
        shared_worker_cycle::is_cyclic_shared_worker,
        worker_type::WorkerType,
    },
    emit_collect::CollectingModule,
    module::{Module, Modules},
    module_graph::{
        GraphTraversalAction, ModuleGraph,
        chunk_group_info::ChunkGroup,
        merged_modules::MergedModuleInfo,
        module_batch::{
            ChunkableModuleBatchGroup, ChunkableModuleOrBatch, ModuleBatch, ModuleBatchGroup,
            ModuleOrBatch,
        },
        module_batches::{BatchingConfig, ModuleBatchesGraphEdge},
    },
    output::OutputAssetsReference,
};

pub struct MakeChunkGroupResult {
    pub chunks: ResolvedVc<Chunks>,
    pub references: Vec<ResolvedVc<Box<dyn OutputAssetsReference>>>,
    pub availability_info: AvailabilityInfo,
    /// The availability the async loaders of this chunk group were created with.
    pub async_loader_availability: ResolvedVc<AsyncLoaderAvailabilityMap>,
}

/// Creates one chunk group from `chunk_groups`, chunking all of them together.
///
/// See [`chunk_group_content`] for how several groups are combined.
pub async fn make_chunk_group(
    chunk_groups: SmallVec<[ChunkGroup; 1]>,
    module_graph: ResolvedVc<ModuleGraph>,
    chunking_context: ResolvedVc<Box<dyn ChunkingContext>>,
    availability_info: AvailabilityInfo,
) -> Result<MakeChunkGroupResult> {
    let can_split_async = chunking_context.chunk_loading().await?.can_split_async();
    let async_chunking_mode = *chunking_context.async_chunking_mode().await?;
    let is_nested_async_availability_enabled = async_chunking_mode.is_nested_availability();
    let is_guaranteed_async_loader_availability_enabled =
        async_chunking_mode.is_guaranteed_async_loader_availability();
    let is_async_cycle_variants_enabled = async_chunking_mode
        .needs_async_cycle_variants(*chunking_context.is_chunk_content_hashing_enabled().await?);
    let should_merge_modules = *chunking_context.is_module_merging_enabled().await?;
    let batching_config = chunking_context.batching_config().to_resolved().await?;

    // With chunk content hashing, async chunk groups in a cycle are created in two variants (see
    // `AvailabilityInfo::in_async_cycle`). `own_cycle` is the cycle this async chunk group is part
    // of, if any.
    let own_cycle =
        if is_async_cycle_variants_enabled && let [ChunkGroup::Async(module)] = &chunk_groups[..] {
            module_graph
                .chunk_group_info()
                .async_cycles()
                .get(module)
                .await?
                .map(|cycle| *cycle)
        } else {
            None
        };
    let is_inner_cycle_variant = own_cycle.is_some() && availability_info.is_in_async_cycle();

    let ChunkGroupContent {
        inner,
        availability_info: new_availability_info,
    } = chunk_group_content(
        module_graph,
        chunk_groups,
        ChunkGroupContentOptions {
            availability_info,
            can_split_async,
            should_merge_modules,
            batching_config,
        },
    )
    .await?;
    let ChunkGroupContentInner {
        chunkable_items,
        batch_groups,
        async_modules,
        collecting_modules,
        worker_modules,
    } = &*inner;

    let async_module_info = module_graph.async_module_info();

    // Attach async info to chunkable modules
    let mut chunk_items = chunkable_items
        .iter()
        .copied()
        .map(|m| {
            ChunkItemOrBatchWithAsyncModuleInfo::from_chunkable_module_or_batch(
                m,
                async_module_info,
                *module_graph,
                *chunking_context,
            )
        })
        .join()
        .await
        .into_iter()
        .filter_map(Result::transpose)
        .collect::<Result<Vec<_>>>()?;

    let chunk_item_batch_groups = batch_groups
        .iter()
        .map(|&batch_group| {
            ChunkItemBatchGroup::from_module_batch_group(
                ChunkableModuleBatchGroup::from_module_batch_group(*batch_group),
                *module_graph,
                *chunking_context,
            )
            .to_resolved()
        })
        .try_join()
        .await?;

    chunk_items.extend(
        collecting_modules
            .into_iter()
            .map(async |module| {
                let Some(entry_chunk_group) = new_availability_info.entry_group() else {
                    bail!("unexpected collect module in non-entry chunk group",);
                };
                let chunk_item = module
                    .as_chunk_item(*module_graph, *chunking_context, *entry_chunk_group)
                    .to_resolved()
                    .await?;
                let chunk_type = chunk_item.ty().await?.to_resolved().await?;
                Ok(ChunkItemOrBatchWithAsyncModuleInfo::ChunkItem(
                    ChunkItemWithAsyncModuleInfo {
                        chunk_item,
                        chunk_type,
                        module: Some(ResolvedVc::upcast(*module)),
                        async_info: None,
                    },
                ))
            })
            .try_join()
            .await?,
    );

    // Insert async chunk loaders for every referenced async module
    let async_availability_info =
        if is_nested_async_availability_enabled || !availability_info.is_in_async_module() {
            new_availability_info.in_async_module()
        } else {
            availability_info
        };
    // The members of `own_cycle` whose async loaders this chunk group contains, and which load the
    // inner variants. The outer variant contains the async loaders of all members, so that the
    // inner variants need none of them. The inner variant contains none.
    let mut cycle_loader_modules = FxIndexSet::default();
    let mut other_async_modules = Vec::new();
    for &module in async_modules.iter() {
        let in_own_cycle = match own_cycle {
            Some(own_cycle) => module_graph
                .chunk_group_info()
                .async_cycles()
                .get(&ResolvedVc::upcast(module))
                .await?
                .is_some_and(|cycle| *cycle == own_cycle),
            None => false,
        };
        if in_own_cycle {
            if !is_inner_cycle_variant {
                cycle_loader_modules.insert(module);
            }
        } else {
            other_async_modules.push(module);
        }
    }
    if let Some(own_cycle) = own_cycle
        && !is_inner_cycle_variant
    {
        for &member in own_cycle.await?.iter() {
            let member = ResolvedVc::try_downcast::<Box<dyn ChunkableModule>>(member)
                .context("Module of an async chunk group is not chunkable")?;
            cycle_loader_modules.insert(member);
        }
    }
    let async_loaders_with_availability = other_async_modules
        .into_iter()
        .map(|module| (module, false))
        .chain(
            cycle_loader_modules
                .into_iter()
                .map(|module| (module, true)),
        )
        .map(async |(module, is_cycle_loader)| {
            // A module this chunk group already contains keeps the canonical availability below,
            // under which it stays available, so its async loader loads nothing.
            let guaranteed = if !is_guaranteed_async_loader_availability_enabled
                || new_availability_info
                    .is_available(module_graph, ChunkableModuleOrBatch::Module(module))
                    .await?
            {
                None
            } else {
                async_availability_info
                    .guaranteed_for_async_loader(module_graph, ResolvedVc::upcast(module))
                    .await?
            };
            let availability_info = match guaranteed {
                Some(availability_info) => availability_info,
                // Only pass on what the async chunk group can observe. The full availability is
                // specific to this chunk group, which would make every async loader unique to it.
                None => {
                    async_availability_info
                        .canonicalize_for_async_loader(module_graph, ResolvedVc::upcast(module))
                        .await?
                }
            }
            // Async loaders of the cycle load the inner variants, all others the outer ones.
            .in_async_cycle(is_cycle_loader);
            let async_loader = chunking_context
                .async_loader_chunk_item(*module, *module_graph, availability_info)
                .to_resolved()
                .await?;
            Ok((module, availability_info, async_loader))
        })
        .try_join()
        .await?;
    let async_loader_availability = ResolvedVc::<AsyncLoaderAvailabilityMap>::cell(
        async_loaders_with_availability
            .iter()
            .map(|&(module, availability_info, _)| (module, availability_info))
            .collect::<FxHashMap<_, _>>(),
    );
    let async_loaders = async_loaders_with_availability
        .into_iter()
        .map(|(_, _, async_loader)| async_loader)
        .collect::<Vec<_>>();
    let async_loader_chunk_items = async_loaders
        .iter()
        .map(async |&chunk_item| {
            let chunk_type = chunk_item.ty().await?.to_resolved().await?;
            Ok(ChunkItemOrBatchWithAsyncModuleInfo::ChunkItem(
                ChunkItemWithAsyncModuleInfo {
                    chunk_item,
                    chunk_type,
                    module: None,
                    async_info: None,
                },
            ))
        })
        .try_join()
        .await?;

    chunk_items.extend(async_loader_chunk_items);

    // Insert worker loaders for every worker module.
    //
    // A worker that spawns itself is rediscovered while chunking its own chunk group. For both
    // worker types that raises the same two hazards: the nested `worker_loader_chunk_item` call
    // must not create a new task per nesting level, and the loader's code must not depend on the
    // content of the chunk it is placed in (`chunk content -> chunk path -> chunk content`). The
    // two types avoid them differently because their loaders embed different things.
    //
    // A web worker loader embeds the paths of *all* chunks of the worker's chunk group, and
    // those paths may be content hashes. So a self-spawning web worker must not list its own
    // chunks again: a worker started *inside* another worker inherits the enclosing worker's
    // availability, the self-reference is then available and bottoms out, and the child worker
    // re-imports the enclosing worker's already-loaded chunks at runtime (see `createWorker`).
    // A worker started by a page needs a self-contained chunk group instead, because page module
    // factories cannot be transferred to the worker runtime. Set the flag on either path so
    // subsequent worker references can distinguish that case.
    //
    // A SharedWorker is different: its instance is identified by its URL, which embeds the
    // worker's chunk list, and *any* creator with the same URL attaches to it. So its chunk group
    // must not depend on the creator, and it always gets a self-contained chunk group (and no
    // preload list, see `createWorker`), even when created inside another worker. Nested
    // workers created inside the shared worker inherit its availability as usual. Without the
    // inherited availability, a SharedWorker that constructs itself (directly or through
    // anything it loads or starts) would list its own chunks again and never terminate. Such
    // cycles are reported as an error by `is_cyclic_shared_worker`, and no loader is created for
    // a cyclic SharedWorker inside a web worker, which cuts the cycle.
    //
    // A Node worker thread loader embeds only the path of the worker's entry chunk, which is
    // derived from the module ident and passed explicitly to `root_entry_chunk_group`. It does
    // not depend on any chunk content, so there is no content cycle. It gets
    // `AvailabilityInfo::root()`:
    //
    // - Its entry chunk must stay self-contained. The Node.js `createWorker` has no equivalent of
    //   the browser preload list, so pruning already-available modules would leave the worker
    //   thread without module factories.
    // - It keeps the arguments of the `worker_loader_chunk_item` task — and therefore its
    //   memoization key — independent of nesting depth, so the rediscovery lands on the *same*
    //   task. This has to happen here, before the task call: arguments are hashed to find the
    //   cached cell, so normalizing inside the task body would be too late.
    //
    //   Availability cannot be used to *detect* that recursion either: for
    //   `new Worker(__filename)` the target module is the module containing the call, so the
    //   enclosing chunk group already lists it as its own entry and it looks "available" even
    //   on the first, non-recursive call.
    //
    // If the Node worker entry path ever became content-hashed, this approach would no longer
    // avoid the content cycle.
    //
    // The referring module references the `createWorker` helper and passes it to the loader
    // at runtime. No origin or helper lookup is needed here — worker entry modules need only be
    // chunkable (and evaluatable for Node worker threads), even when wrapped in a facade.
    let worker_loaders = worker_modules
        .iter()
        .copied()
        .map(async |(module, worker_type)| {
            let availability_info = match worker_type {
                WorkerType::WebWorker => if availability_info.is_in_web_worker() {
                    new_availability_info
                } else {
                    AvailabilityInfo::root()
                }
                .in_web_worker(),
                WorkerType::SharedWebWorker => {
                    if availability_info.is_in_web_worker()
                        && *is_cyclic_shared_worker(*module_graph, *ResolvedVc::upcast(module))
                            .await?
                    {
                        return Ok(None);
                    }
                    AvailabilityInfo::root().in_web_worker()
                }
                WorkerType::NodeWorkerThread => AvailabilityInfo::root(),
            };
            Ok(Some(
                chunking_context
                    .worker_loader_chunk_item(
                        *module,
                        worker_type,
                        *module_graph,
                        availability_info,
                    )
                    .to_resolved()
                    .await?,
            ))
        })
        .try_flat_join()
        .await?;
    let worker_loader_chunk_items = worker_loaders
        .iter()
        .map(async |&chunk_item| {
            let chunk_type = chunk_item.ty().await?.to_resolved().await?;
            Ok(ChunkItemOrBatchWithAsyncModuleInfo::ChunkItem(
                ChunkItemWithAsyncModuleInfo {
                    chunk_item,
                    chunk_type,
                    module: None,
                    async_info: None,
                },
            ))
        })
        .try_join()
        .await?;
    chunk_items.extend(worker_loader_chunk_items);

    // Pass chunk items to chunking algorithm
    let chunks = make_chunks(
        *module_graph,
        *chunking_context,
        Vc::cell(chunk_items),
        Vc::cell(chunk_item_batch_groups),
        rcstr!(""),
    )
    .to_resolved()
    .await?;

    let mut all_references: Vec<ResolvedVc<Box<dyn OutputAssetsReference>>> =
        ResolvedVc::upcast_vec(async_loaders);
    all_references.extend(ResolvedVc::upcast_vec(worker_loaders));
    Ok(MakeChunkGroupResult {
        chunks,
        references: all_references,
        availability_info: new_availability_info,
        async_loader_availability,
    })
}

#[turbo_tasks::task_input]
#[derive(Debug, Clone, Hash, PartialEq, Eq, Encode, Decode)]
pub struct ChunkGroupContentOptions {
    /// The availability info of the chunk group
    pub availability_info: AvailabilityInfo,
    /// Whether async modules can be split into separate chunks
    pub can_split_async: bool,
    /// Whether module merging is enabled
    pub should_merge_modules: bool,
    /// The batching config to use
    pub batching_config: ResolvedVc<BatchingConfig>,
}

/// Computes the content of one chunk group made of all `chunk_groups`.
///
/// The groups are chunked together, in a single task: the traversal starts from the entries of each
/// group in list order and shares its state, so a module reached from an earlier group is not
/// collected again for a later one. The resulting availability includes all of them. The modules
/// of all [`ChunkGroup::Entry`] groups together form the entry group. Groups listed more than once
/// are chunked once; an empty list is an error.
pub async fn chunk_group_content(
    module_graph: ResolvedVc<ModuleGraph>,
    chunk_groups: SmallVec<[ChunkGroup; 1]>,
    options: ChunkGroupContentOptions,
) -> Result<ChunkGroupContent> {
    let availability_info = options.availability_info;
    let chunk_groups = dedup_chunk_groups(chunk_groups)?;

    let entry_group: Option<ResolvedVc<Modules>> =
        entry_group_modules(&chunk_groups).map(ResolvedVc::cell);

    let available_chunk_groups = chunk_groups
        .iter()
        .map(ChunkGroup::key)
        .collect::<SmallVec<[_; 1]>>();
    let chunk_group_content = chunk_group_content_operation(module_graph, chunk_groups, options);
    let mut availability_info = availability_info;
    for available_chunk_group in available_chunk_groups {
        availability_info = availability_info
            .with_chunk_group(module_graph, available_chunk_group)
            .await?;
    }

    let availability_info = if let Some(entry_group) = entry_group {
        availability_info.with_entry_group(entry_group)
    } else {
        availability_info
    };
    let inner = chunk_group_content.connect().await?;

    Ok(ChunkGroupContent {
        inner,
        availability_info,
    })
}

/// Rejects an empty list and drops groups that are listed more than once (by key), keeping list
/// order.
fn dedup_chunk_groups(
    chunk_groups: SmallVec<[ChunkGroup; 1]>,
) -> Result<SmallVec<[ChunkGroup; 1]>> {
    if chunk_groups.is_empty() {
        bail!("Cannot chunk an empty list of chunk groups");
    }
    let mut keys = FxHashSet::default();
    Ok(chunk_groups
        .into_iter()
        .filter(|chunk_group| keys.insert(chunk_group.key()))
        .collect())
}

/// The modules of all [`ChunkGroup::Entry`] groups in `chunk_groups`, in list order, or `None` if
/// there are none.
fn entry_group_modules(chunk_groups: &[ChunkGroup]) -> Option<Vec<ResolvedVc<Box<dyn Module>>>> {
    let mut modules = FxIndexSet::default();
    let mut has_entry_group = false;
    for chunk_group in chunk_groups {
        if let ChunkGroup::Entry(entries) = chunk_group {
            has_entry_group = true;
            modules.extend(entries.iter().copied());
        }
    }
    has_entry_group.then(|| modules.into_iter().collect())
}

#[turbo_tasks::function(operation)]
async fn chunk_group_content_operation(
    module_graph: ResolvedVc<ModuleGraph>,
    chunk_groups: SmallVec<[ChunkGroup; 1]>,
    ChunkGroupContentOptions {
        availability_info,
        can_split_async,
        should_merge_modules,
        batching_config,
    }: ChunkGroupContentOptions,
) -> Result<Vc<ChunkGroupContentInner>> {
    let module_batches_graph = module_graph.module_batches(*batching_config).await?;

    type ModuleToChunkableMap = FxHashMap<ModuleOrBatch, ChunkableModuleOrBatch>;

    struct TraverseState {
        unsorted_items: ModuleToChunkableMap,
        chunkable_items: FxIndexSet<ChunkableModuleOrBatch>,
        async_modules: OrderedAutoSet<ResolvedVc<Box<dyn ChunkableModule>>>,
        collecting_modules: OrderedAutoSet<ResolvedVc<Box<dyn CollectingModule>>>,
        worker_modules: OrderedAutoSet<(ResolvedVc<Box<dyn ChunkableModule>>, WorkerType)>,
    }

    let mut state = TraverseState {
        unsorted_items: FxHashMap::default(),
        chunkable_items: FxIndexSet::default(),
        async_modules: OrderedAutoSet::default(),
        collecting_modules: OrderedAutoSet::default(),
        worker_modules: OrderedAutoSet::default(),
    };

    let chunk_group_info = module_graph.chunk_group_info();
    let chunk_group_indices = chunk_groups
        .iter()
        .map(async |chunk_group| chunk_group_info.get_index_of(chunk_group.key()).await)
        .try_join()
        .await?;
    // Only the registered chunk groups being chunked, so this doesn't depend on other chunk
    // groups (or on the whole `ChunkGroupInfo`).
    let registered_chunk_groups = {
        let all_chunk_groups = chunk_group_info.chunk_groups().keyed_reader().await?;
        chunk_group_indices
            .iter()
            .map(|&index| {
                all_chunk_groups
                    .get(&index)
                    .cloned()
                    .with_context(|| format!("chunk group index {index} is out of range"))
            })
            .collect::<Result<SmallVec<[_; 1]>>>()?
    };
    let available_chunk_groups = match availability_info.available_chunk_groups() {
        Some(available_chunk_groups) => {
            let available_chunk_groups = available_chunk_groups.await?;
            Some(available_chunk_groups)
        }
        None => None,
    };
    // The bitmap indexes this graph's `ChunkGroupInfo`; indices of another graph would resolve
    // to unrelated chunk groups and silently drop modules.
    let available_chunk_groups = available_chunk_groups
        .as_ref()
        .map(|available| available.chunk_groups(module_graph))
        .transpose()?;
    let module_chunk_groups = chunk_group_info.module_chunk_groups().await?;
    let async_loader_chunk_groups = chunk_group_info.async_loader_chunk_groups().await?;

    // The ordered entries of all groups, in list order. An entry shared by several groups is
    // traversed once.
    let mut ordered_entries = FxIndexSet::default();
    for (&index, chunk_group) in chunk_group_indices.iter().zip(&registered_chunk_groups) {
        ordered_entries.extend(module_batches_graph.get_ordered_entries(chunk_group, index)?);
    }
    let entries = ordered_entries
        .into_iter()
        .map(|entry| module_batches_graph.get_entry_index(entry))
        .try_join()
        .await?;

    let active_page_entries: Option<FxHashSet<ResolvedVc<Box<dyn Module>>>> =
        if let Some(entry_modules) = entry_group_modules(&chunk_groups) {
            Some(entry_modules.into_iter().collect())
        } else if let Some(entry_group) = availability_info.entry_group() {
            Some(entry_group.await?.iter().copied().collect())
        } else {
            None
        };

    {
        let _span = tracing::trace_span!("traversal").entered();
        module_batches_graph.traverse_edges_from_entries_dfs(
            entries,
            active_page_entries.as_ref(),
            &mut state,
            |parent_info, &node, state| {
                // A worker edge points straight at the worker's entry module. Record it (with
                // the worker type from the edge) so `make_chunk_group` can create the real
                // `WorkerLoaderModule` from it with this chunk group's availability info, then
                // exclude it: the worker's own modules belong to the worker's chunk group, not
                // this one.
                //
                // The `createWorker` runtime helper the loader's generated code requires is
                // *not* discovered through this edge — `WorkerAssetReference` declares it as a
                // separate reference on the module containing the `new Worker(...)` call, so it
                // is chunked into this group by normal parallel traversal.
                if let Some((
                    _,
                    ModuleBatchesGraphEdge {
                        ty: ChunkingType::Worker { ty },
                        module,
                        ..
                    },
                )) = parent_info
                {
                    let worker_entry =
                        module.context("Module in worker chunking edge is missing")?;
                    let Some(worker_entry) =
                        ResolvedVc::try_downcast::<Box<dyn ChunkableModule>>(worker_entry)
                    else {
                        bail!("worker entry module must be chunkable");
                    };
                    state.worker_modules.insert((worker_entry, *ty));
                    return Ok(GraphTraversalAction::Exclude);
                }

                if matches!(node, ModuleOrBatch::None(_)) {
                    return Ok(GraphTraversalAction::Continue);
                }
                // Traced modules are completely ignored during chunking
                if let Some((
                    _,
                    ModuleBatchesGraphEdge {
                        ty: ChunkingType::Traced { .. },
                        ..
                    },
                )) = parent_info
                {
                    return Ok(GraphTraversalAction::Exclude);
                }

                if let Some(collecting_module) = parent_info
                    .and_then(|(_, edge)| edge.module)
                    .and_then(ResolvedVc::try_downcast::<Box<dyn CollectingModule>>)
                {
                    state.collecting_modules.insert(collecting_module);
                    return Ok(GraphTraversalAction::Continue);
                }

                let Some(chunkable_node) = ChunkableModuleOrBatch::from_module_or_batch(node)
                else {
                    return Ok(GraphTraversalAction::Exclude);
                };

                let is_available = module_batches_graph
                    .get_first_module(chunkable_node)
                    .and_then(|module| module_chunk_groups.get(&module))
                    .is_some_and(|groups| {
                        available_chunk_groups
                            .is_some_and(|available| !groups.is_disjoint(available))
                    });

                let Some((_, edge)) = parent_info else {
                    // An entry from the entries list
                    return Ok(if is_available {
                        GraphTraversalAction::Exclude
                    } else if state
                        .unsorted_items
                        .try_insert(node, chunkable_node)
                        .is_ok()
                    {
                        GraphTraversalAction::Continue
                    } else {
                        GraphTraversalAction::Exclude
                    });
                };

                Ok(match edge.ty {
                    ChunkingType::Parallel { .. }
                    | ChunkingType::Shared { .. }
                    | ChunkingType::Collected { .. } => {
                        if is_available {
                            GraphTraversalAction::Exclude
                        } else if state
                            .unsorted_items
                            .try_insert(node, chunkable_node)
                            .is_ok()
                        {
                            GraphTraversalAction::Continue
                        } else {
                            GraphTraversalAction::Exclude
                        }
                    }
                    ChunkingType::Async => {
                        if can_split_async {
                            let chunkable_module =
                                ResolvedVc::try_downcast(edge.module.unwrap())
                                    .context("Module in async chunking edge is not chunkable")?;
                            let is_async_loader_available = async_loader_chunk_groups
                                .get(&ResolvedVc::upcast(chunkable_module))
                                .is_some_and(|groups| {
                                    available_chunk_groups
                                        .is_some_and(|available| !groups.is_disjoint(available))
                                });
                            if !is_async_loader_available {
                                state.async_modules.insert(chunkable_module);
                            }
                            GraphTraversalAction::Exclude
                        } else if is_available {
                            GraphTraversalAction::Exclude
                        } else if state
                            .unsorted_items
                            .try_insert(node, chunkable_node)
                            .is_ok()
                        {
                            GraphTraversalAction::Continue
                        } else {
                            GraphTraversalAction::Exclude
                        }
                    }
                    ChunkingType::Traced { .. } => {
                        // handled above before the sidecast
                        unreachable!();
                    }
                    ChunkingType::PerEntry => {
                        // TODO currently not implemented
                        bail!(
                            "ChunkingType::PerEntry is currently only supported for \
                             CollectingModule"
                        );
                    }
                    ChunkingType::Emitted { .. } => {
                        // Already handled during module graph construction
                        GraphTraversalAction::Exclude
                    }
                    ChunkingType::Isolated { .. } => {
                        // TODO currently not implemented
                        GraphTraversalAction::Exclude
                    }
                    ChunkingType::Worker { .. } => {
                        // Handled above, before the chunkable downcast, so the worker's entry
                        // module can be recorded off the edge and excluded from this group.
                        unreachable!("worker edges return early");
                    }
                })
            },
            |_, node, state| {
                // Insert modules in topological order
                if let Some(chunkable_module) = state.unsorted_items.get(node).copied() {
                    state.chunkable_items.insert(chunkable_module);
                }
            },
        )?;
    }

    let should_merge_modules = if should_merge_modules {
        let merged_modules = module_graph.merged_modules();
        let merged_modules_ref = merged_modules.await?;
        Some((merged_modules, merged_modules_ref))
    } else {
        None
    };

    let chunkable_items = if let Some((merged_modules, merged_modules_ref)) = &should_merge_modules
    {
        // Look up every module in one keyed read of the replacements (instead of one keyed read
        // per module), so this only depends on the entries of the modules in this chunk group.
        let mut items = Vec::with_capacity(state.chunkable_items.len());
        let mut batches = Vec::new();
        {
            let replacements = merged_modules_ref.replacements.keyed_reader().await?;
            let _span = tracing::trace_span!("replace with merged modules").entered();
            for chunkable_module in state.chunkable_items {
                match chunkable_module {
                    ChunkableModuleOrBatch::Module(module) => {
                        match replacements.get(&ResolvedVc::upcast::<Box<dyn Module>>(module)) {
                            // Already included in another merged module.
                            Some(None) => {}
                            Some(Some(replacement)) => {
                                items.push(ChunkableModuleOrBatch::Module(*replacement))
                            }
                            None => items.push(ChunkableModuleOrBatch::Module(module)),
                        }
                    }
                    ChunkableModuleOrBatch::Batch(batch) => {
                        batches.push((items.len(), batch));
                        // Placeholder, replaced by the mapped batch below.
                        items.push(ChunkableModuleOrBatch::Batch(batch));
                    }
                    ChunkableModuleOrBatch::None(i) => items.push(ChunkableModuleOrBatch::None(i)),
                }
            }
        }
        let mapped_batches = batches
            .iter()
            .map(|&(_, batch)| map_module_batch(*merged_modules, *batch).to_resolved())
            .try_join()
            .await?;
        for ((position, _), batch) in batches.into_iter().zip(mapped_batches) {
            items[position] = ChunkableModuleOrBatch::Batch(batch);
        }
        items
    } else {
        state.chunkable_items.into_iter().collect()
    };

    let mut batch_groups = FxIndexSet::default();
    for &module in &chunkable_items {
        if let Some(batch_group) = module_batches_graph.get_batch_group(&module.into()) {
            batch_groups.insert(batch_group);
        }
    }

    let batch_groups = if let Some((merged_modules, _)) = &should_merge_modules {
        batch_groups
            .into_iter()
            .map(|group| map_module_batch_group(*merged_modules, *group).to_resolved())
            .try_join()
            .await?
    } else {
        batch_groups.into_iter().collect()
    };

    Ok(ChunkGroupContentInner {
        chunkable_items,
        batch_groups,
        async_modules: state.async_modules,
        collecting_modules: state.collecting_modules,
        worker_modules: state.worker_modules,
    }
    .cell())
}

#[turbo_tasks::function]
async fn map_module_batch(
    merged_modules: Vc<MergedModuleInfo>,
    batch: Vc<ModuleBatch>,
) -> Result<Vc<ModuleBatch>> {
    let merged_modules = merged_modules.await?;
    let batch_ref = batch.await?;

    let modified = AtomicBool::new(false);
    let modules = batch_ref
        .modules
        .iter()
        .copied()
        .map(async |module| {
            let module = match merged_modules
                .should_replace_module(ResolvedVc::upcast(module))
                .await?
            {
                Some(None) => {
                    modified.store(true, std::sync::atomic::Ordering::Relaxed);
                    return Ok(None);
                }
                Some(Some(replacement)) => {
                    modified.store(true, std::sync::atomic::Ordering::Relaxed);
                    replacement
                }
                None => module,
            };

            Ok(Some(module))
        })
        .try_flat_join()
        .await?;

    if modified.into_inner() {
        Ok(ModuleBatch::new(
            modules.into_boxed_slice(),
            batch_ref.chunk_groups.clone(),
        ))
    } else {
        Ok(batch)
    }
}

#[turbo_tasks::function]
async fn map_module_batch_group(
    merged_modules: Vc<MergedModuleInfo>,
    group: Vc<ModuleBatchGroup>,
) -> Result<Vc<ModuleBatchGroup>> {
    let merged_modules_ref = merged_modules.await?;
    let group_ref = group.await?;

    let modified = AtomicBool::new(false);
    let items = group_ref
        .items
        .iter()
        .copied()
        .map(async |chunkable_module| match chunkable_module {
            ModuleOrBatch::Module(module) => {
                let module = match merged_modules_ref.should_replace_module(module).await? {
                    Some(None) => {
                        modified.store(true, std::sync::atomic::Ordering::Relaxed);
                        return Ok(None);
                    }
                    Some(Some(replacement)) => {
                        modified.store(true, std::sync::atomic::Ordering::Relaxed);
                        ResolvedVc::upcast(replacement)
                    }
                    None => module,
                };

                Ok(Some(ModuleOrBatch::Module(module)))
            }
            ModuleOrBatch::Batch(batch) => {
                let replacement = map_module_batch(merged_modules, *batch)
                    .to_resolved()
                    .await?;
                if replacement != batch {
                    modified.store(true, std::sync::atomic::Ordering::Relaxed);
                }
                Ok(Some(ModuleOrBatch::Batch(replacement)))
            }
            ModuleOrBatch::None(i) => Ok(Some(ModuleOrBatch::None(i))),
        })
        .try_flat_join()
        .await?;

    if modified.into_inner() {
        Ok(ModuleBatchGroup::new(items, group_ref.chunk_groups.clone()))
    } else {
        Ok(group)
    }
}

#[cfg(test)]
mod tests {
    use anyhow::Result;
    use smallvec::smallvec;
    use turbo_rcstr::rcstr;
    use turbo_tasks::{Completion, OperationVc, ResolvedVc, Vc};
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};
    use turbo_tasks_fs::{File, FileContent, FileSystem, VirtualFileSystem};

    use super::{dedup_chunk_groups, entry_group_modules};
    use crate::{
        asset::{Asset, AssetContent},
        chunk::{ChunkGroupContentInner, ChunkItem, ChunkableModule, ChunkingContext},
        ident::AssetIdent,
        module::{Module, ModuleSideEffects},
        module_graph::{ModuleGraph, chunk_group_info::ChunkGroup},
        raw_module::RawModule,
        source::{OptionSource, Source},
        virtual_source::VirtualSource,
    };

    /// A [`ChunkableModule`] that is only used for its identity.
    #[turbo_tasks::value]
    struct TestChunkableModule {
        path: turbo_tasks_fs::FileSystemPath,
    }

    #[turbo_tasks::value_impl]
    impl Asset for TestChunkableModule {
        #[turbo_tasks::function]
        fn content(&self) -> Vc<AssetContent> {
            panic!("TestChunkableModule::content shouldn't be called")
        }
    }

    #[turbo_tasks::value_impl]
    impl Module for TestChunkableModule {
        #[turbo_tasks::function]
        fn ident(&self) -> Vc<AssetIdent> {
            AssetIdent::from_path(self.path.clone()).into_vc()
        }

        #[turbo_tasks::function]
        fn source(&self) -> Vc<OptionSource> {
            Vc::cell(None)
        }

        #[turbo_tasks::function]
        fn side_effects(self: Vc<Self>) -> Vc<ModuleSideEffects> {
            ModuleSideEffects::SideEffectful.cell()
        }
    }

    #[turbo_tasks::value_impl]
    impl ChunkableModule for TestChunkableModule {
        #[turbo_tasks::function]
        fn as_chunk_item(
            self: Vc<Self>,
            _module_graph: Vc<ModuleGraph>,
            _chunking_context: Vc<Box<dyn ChunkingContext>>,
        ) -> Vc<Box<dyn ChunkItem>> {
            panic!("TestChunkableModule::as_chunk_item shouldn't be called")
        }
    }

    async fn test_chunkable_module(name: &str) -> Result<ResolvedVc<Box<dyn ChunkableModule>>> {
        let root = VirtualFileSystem::new_with_name(rcstr!("chunk-group-test"))
            .root()
            .await?;
        Ok(ResolvedVc::upcast(
            TestChunkableModule {
                path: root.join(name)?,
            }
            .resolved_cell(),
        ))
    }

    #[turbo_tasks::function(operation, root)]
    async fn chunk_group_content_equality_operation() -> Result<Vc<Completion>> {
        let a = test_chunkable_module("a.js").await?;
        let b = test_chunkable_module("b.js").await?;
        let content =
            |async_modules: [ResolvedVc<Box<dyn ChunkableModule>>; 2]| ChunkGroupContentInner {
                chunkable_items: vec![],
                batch_groups: vec![],
                async_modules: async_modules.into_iter().collect(),
                collecting_modules: Default::default(),
                worker_modules: Default::default(),
            };
        assert!(content([a, b]) == content([a, b]));
        // The order is the order of the chunk items, so a reorder must not compare equal.
        assert!(content([a, b]) != content([b, a]));
        Ok(Completion::new())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn chunk_group_content_equality_is_order_sensitive() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async {
            chunk_group_content_equality_operation()
                .read_strongly_consistent()
                .await?;
            Ok(())
        })
        .await
        .unwrap();
    }

    #[turbo_tasks::value(transparent)]
    struct ContentStep(turbo_tasks::State<u32>);

    #[turbo_tasks::function(operation, root)]
    fn content_step_operation() -> Vc<ContentStep> {
        ContentStep(turbo_tasks::State::new(0)).cell()
    }

    #[turbo_tasks::value(transparent)]
    struct TestModules(Vec<ResolvedVc<Box<dyn ChunkableModule>>>);

    #[turbo_tasks::function(operation, root)]
    async fn content_test_modules_operation() -> Result<Vc<TestModules>> {
        Ok(Vc::cell(vec![
            test_chunkable_module("a.js").await?,
            test_chunkable_module("b.js").await?,
        ]))
    }

    /// Step 1 and 2 produce the same content, step 3 reorders it.
    #[turbo_tasks::function(operation, root)]
    async fn content_by_step_operation(
        step: ResolvedVc<ContentStep>,
        modules: ResolvedVc<TestModules>,
    ) -> Result<Vc<ChunkGroupContentInner>> {
        let step = *step.await?.get();
        let modules = modules.await?;
        let (a, b) = (modules[0], modules[1]);
        let async_modules = if step >= 3 { [b, a] } else { [a, b] };
        Ok(ChunkGroupContentInner {
            chunkable_items: vec![],
            batch_groups: vec![],
            async_modules: async_modules.into_iter().collect(),
            collecting_modules: Default::default(),
            worker_modules: Default::default(),
        }
        .cell())
    }

    static CONTENT_READS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    #[turbo_tasks::value]
    struct ContentReadResult {
        execution: usize,
        first_async_module: ResolvedVc<Box<dyn ChunkableModule>>,
    }

    /// Stands in for the chunking of a chunk group: reads its content and counts executions.
    #[turbo_tasks::function(operation, root)]
    async fn read_content_operation(
        content: OperationVc<ChunkGroupContentInner>,
    ) -> Result<Vc<ContentReadResult>> {
        let content = content.connect().await?;
        Ok(ContentReadResult {
            execution: CONTENT_READS.fetch_add(1, std::sync::atomic::Ordering::SeqCst),
            first_async_module: *content.async_modules.iter().next().unwrap(),
        }
        .cell())
    }

    /// A recomputed chunk group content that compares equal doesn't invalidate its readers, a
    /// reordered one does.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn chunk_group_content_is_compared_on_update() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async {
            let step_op = content_step_operation();
            let step_vc = step_op.resolve().strongly_consistent().await?;
            let step = step_op.read_strongly_consistent().await?;
            step.set(1);
            let modules_op = content_test_modules_operation();
            let modules = modules_op.read_strongly_consistent().await?;
            let modules_vc = modules_op.resolve().strongly_consistent().await?;
            let content = content_by_step_operation(step_vc, modules_vc);
            let read = read_content_operation(content);

            let read1 = read.read_strongly_consistent().await?;
            assert_eq!(read1.first_async_module, modules[0]);

            // Recomputed, but equal: the reader isn't recomputed.
            step.set(2);
            let read2 = read.read_strongly_consistent().await?;
            assert_eq!(read2.execution, read1.execution);

            // Reordered: the reader is recomputed and sees the new order.
            step.set(3);
            let read3 = read.read_strongly_consistent().await?;
            assert_ne!(read3.execution, read2.execution);
            assert_eq!(read3.first_async_module, modules[1]);
            Ok(())
        })
        .await
        .unwrap();
    }

    async fn test_module(name: &str) -> Result<ResolvedVc<Box<dyn Module>>> {
        let root = VirtualFileSystem::new_with_name(rcstr!("chunk-group-test"))
            .root()
            .await?;
        let source = Vc::upcast::<Box<dyn Source>>(VirtualSource::new(
            root.join(name)?,
            AssetContent::file(FileContent::Content(File::from("")).cell()),
        ));
        Vc::upcast::<Box<dyn Module>>(RawModule::new(source))
            .to_resolved()
            .await
    }

    #[turbo_tasks::function(operation, root)]
    async fn combines_chunk_group_lists_operation() -> Result<Vc<Completion>> {
        let error = dedup_chunk_groups(smallvec![]).unwrap_err().to_string();
        assert_eq!(error, "Cannot chunk an empty list of chunk groups");

        let a = test_module("a.js").await?;
        let b = test_module("b.js").await?;
        let c = test_module("c.js").await?;

        let shared_a = ChunkGroup::Shared(a);
        let shared_b = ChunkGroup::Shared(b);
        let groups = dedup_chunk_groups(smallvec![
            shared_a.clone(),
            shared_b.clone(),
            shared_a.clone()
        ])?;
        assert_eq!(
            groups.iter().map(ChunkGroup::key).collect::<Vec<_>>(),
            vec![shared_a.key(), shared_b.key()]
        );

        assert_eq!(entry_group_modules(&[ChunkGroup::Shared(a)]), None);
        assert_eq!(
            entry_group_modules(&[
                ChunkGroup::Entry(vec![a, b]),
                ChunkGroup::Shared(c),
                ChunkGroup::Entry(vec![b, c]),
            ]),
            Some(vec![a, b, c])
        );

        Ok(Completion::new())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn combines_chunk_group_lists() {
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async {
            combines_chunk_group_lists_operation()
                .read_strongly_consistent()
                .await?;
            Ok(())
        })
        .await
        .unwrap();
    }
}
