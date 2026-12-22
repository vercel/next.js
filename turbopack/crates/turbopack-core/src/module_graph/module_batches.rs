use std::{
    collections::{VecDeque, hash_map::Entry},
    hash::BuildHasherDefault,
    mem::take,
};

use anyhow::{Context, Result, bail};
use bincode::{Decode, Encode};
use either::Either;
use itertools::Itertools;
use petgraph::graph::{DiGraph, EdgeIndex, NodeIndex};
use rustc_hash::{FxHashMap, FxHashSet, FxHasher};
use serde::{Deserialize, Serialize};
use tracing::Instrument;
use turbo_bitset::Bitset;
use turbo_prehash::BuildHasherExt;
use turbo_tasks::{
    FxIndexMap, FxIndexSet, JoinIterExt, NonLocalValue, OrderedAutoSet, ResolvedVc, TryJoinIterExt,
    ValueToString, Vc, turbobail,
};

use crate::{
    chunk::{ChunkableModule, ChunkingType},
    module::Module,
    module_graph::{
        GraphTraversalAction, ModuleGraph,
        chunk_group_info::{
            ChunkGroup, ChunkGroupIdentSet, ChunkGroupKey, is_isolated_merged_chunk_group_with_tag,
        },
        module_batch::{
            ChunkableModuleOrBatch, IdentStrings, ModuleBatch, ModuleBatchGroup, ModuleOrBatch,
        },
        traced_di_graph::{TracedDiGraph, iter_neighbors_rev},
    },
};
#[turbo_tasks::value(task_input)]
#[derive(Debug, Clone, Default, Hash)]
pub struct BatchingConfig {
    /// Use a heuristic based on the module path to create batches. It aims for batches of a good
    /// size.
    pub use_heuristic: bool,
}

#[turbo_tasks::value_impl]
impl BatchingConfig {
    #[turbo_tasks::function]
    pub fn new(config: BatchingConfig) -> Vc<Self> {
        config.cell()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, NonLocalValue)]
pub struct ModuleBatchesGraphEdge {
    pub ty: ChunkingType,
    pub module: Option<ResolvedVc<Box<dyn Module>>>,
    /// If set, this edge is only active when chunking for this page entry.
    pub active_for_page_entry: Option<ResolvedVc<Box<dyn Module>>>,
}

#[derive(Debug, Clone, NonLocalValue, Encode, Decode)]
struct EntriesList(pub OrderedAutoSet<ResolvedVc<Box<dyn Module>>>);

#[turbo_tasks::value(cell = "new", eq = "manual")]
pub struct ModuleBatchesGraph {
    graph: TracedDiGraph<ModuleOrBatch, ModuleBatchesGraphEdge>,

    // NodeIndex isn't necessarily stable (because of swap_remove), but we never remove nodes.
    //
    // HashMaps have nondeterministic order, but this map is only used for lookups and not
    // iteration.
    //
    // This contains Vcs, but they are already contained in the graph.
    #[turbo_tasks(unsafe_ignore)]
    #[bincode(with_serde)]
    entries: FxHashMap<ResolvedVc<Box<dyn Module>>, NodeIndex>,
    batch_groups: FxHashMap<ModuleOrBatch, ResolvedVc<ModuleBatchGroup>>,
    /// The first module of each batch. All modules in a batch have the same chunk groups.
    batch_first_modules: FxHashMap<ResolvedVc<ModuleBatch>, ResolvedVc<Box<dyn Module>>>,

    /// For chunk groups where the postorder of entries is different than the order of the
    /// `ChunkGroup::entries()` this contains Some with the postorder list of entries of that chunk
    /// group. The index in this list corresponds to the chunk group index (see
    /// [`crate::module_graph::chunk_group_info::ChunkGroupInfo::chunk_groups`]).
    ordered_entries: Vec<Option<EntriesList>>,
}

impl ModuleBatchesGraph {
    pub async fn get_entry_index(&self, entry: ResolvedVc<Box<dyn Module>>) -> Result<NodeIndex> {
        let Some(entry) = self.entries.get(&entry) else {
            if cfg!(debug_assertions) {
                let possible_entries = format!(
                    "{:#?}",
                    self.entries
                        .keys()
                        .map(|e| e.ident().to_string())
                        .try_join()
                        .await?
                );
                turbobail!(
                    "Entry {} is not in graph (possible entries: {})",
                    entry.ident(),
                    possible_entries
                );
            } else {
                bail!("Entry is not in graph");
            }
        };
        Ok(*entry)
    }

    /// The entries of `chunk_group` (the chunk group with index `idx`) in postorder.
    ///
    /// `chunk_group` and this graph are read from different cells. While they recompute, an
    /// eventually consistent reader can pair them from different executions, so a mismatch is an
    /// error (the reader is recomputed once both are updated) rather than a panic.
    pub fn get_ordered_entries<'l>(
        &'l self,
        chunk_group: &'l ChunkGroup,
        idx: usize,
    ) -> Result<impl Iterator<Item = ResolvedVc<Box<dyn Module>>> + 'l> {
        if let Some(EntriesList(ordered_entries)) = self
            .ordered_entries
            .get(idx)
            .as_ref()
            .and_then(|o| o.as_ref())
        {
            if ordered_entries.len() != chunk_group.entries_count() {
                bail!(
                    "ordered entries of chunk group {idx} have {} entries, the chunk group has {}",
                    ordered_entries.len(),
                    chunk_group.entries_count()
                );
            }
            Ok(Either::Left(ordered_entries.iter().copied()))
        } else {
            Ok(Either::Right(chunk_group.entries()))
        }
    }

    pub fn get_batch_group(
        &self,
        module_or_batch: &ModuleOrBatch,
    ) -> Option<ResolvedVc<ModuleBatchGroup>> {
        self.batch_groups.get(module_or_batch).copied()
    }

    pub async fn get_entry(&self, entry: ResolvedVc<Box<dyn Module>>) -> Result<ModuleOrBatch> {
        let entry = self.get_entry_index(entry).await?;
        Ok(*self.graph.node_weight(entry).unwrap())
    }

    /// Every page entry that scopes an edge of this graph (see
    /// [`ModuleBatchesGraphEdge::active_for_page_entry`]). Passing all of them as the active page
    /// entries of [`ModuleBatchesGraph::traverse_edges_from_entries_dfs`] follows every scoped
    /// edge, which visits a superset of what chunking for any single page entry visits.
    pub(crate) fn all_page_entry_scopes(&self) -> FxHashSet<ResolvedVc<Box<dyn Module>>> {
        self.graph
            .edge_weights()
            .filter_map(|edge| edge.active_for_page_entry)
            .collect()
    }

    pub(crate) fn get_first_module(
        &self,
        item: ChunkableModuleOrBatch,
    ) -> Option<ResolvedVc<Box<dyn Module>>> {
        match item {
            ChunkableModuleOrBatch::Module(module) => Some(ResolvedVc::upcast(module)),
            ChunkableModuleOrBatch::Batch(batch) => self.batch_first_modules.get(&batch).copied(),
            ChunkableModuleOrBatch::None(_) => None,
        }
    }

    // Clippy complains but there's a type error without the bound
    #[allow(clippy::implied_bounds_in_impls)]
    /// Traverses all reachable edges in dfs order. The preorder visitor can be used to
    /// forward state down the graph, and to skip subgraphs
    ///
    /// Use this to collect batches/modules in evaluation order.
    ///
    /// Target nodes can be revisited (once per incoming edge).
    /// Edges are traversed in normal order, so should correspond to reference order.
    ///
    /// * `entries` - The entry modules to start the traversal from
    /// * `state` - The state to be passed to the visitors
    /// * `visit_preorder` - Called before visiting the children of a node.
    ///    - Receives: (originating &ModuleBatchesGraphNode, edge &ChunkingType), target
    ///      &ModuleBatchesGraphNode, state &S
    ///    - Can return [GraphTraversalAction]s to control the traversal
    /// * `visit_postorder` - Called after visiting the children of a node. Return
    ///    - Receives: (originating &ModuleBatchesGraphNode, edge &ChunkingType), target
    ///      &ModuleBatchesGraphNode, state &S
    pub fn traverse_edges_from_entries_dfs<'a, S>(
        &'a self,
        entries: impl IntoIterator<
            Item = NodeIndex,
            IntoIter = impl Iterator<Item = NodeIndex> + DoubleEndedIterator,
        >,
        active_page_entries: Option<&FxHashSet<ResolvedVc<Box<dyn Module>>>>,
        state: &mut S,
        mut visit_preorder: impl FnMut(
            Option<(&'a ModuleOrBatch, &'a ModuleBatchesGraphEdge)>,
            &'a ModuleOrBatch,
            &mut S,
        ) -> Result<GraphTraversalAction>,
        mut visit_postorder: impl FnMut(
            Option<(&'a ModuleOrBatch, &'a ModuleBatchesGraphEdge)>,
            &'a ModuleOrBatch,
            &mut S,
        ),
    ) -> Result<()> {
        let graph = &self.graph;

        enum ReverseDFSPass {
            Visit,
            ExpandAndVisit,
        }

        let entries = entries.into_iter();
        #[allow(clippy::type_complexity)] // This is a temporary internal structure
        let mut stack: Vec<(ReverseDFSPass, Option<(NodeIndex, EdgeIndex)>, NodeIndex)> = entries
            .rev()
            .map(|e| (ReverseDFSPass::ExpandAndVisit, None, e))
            .collect();
        let mut expanded = FxHashSet::default();
        while let Some((pass, parent, current)) = stack.pop() {
            let parent_arg = parent.map(|(node, edge)| {
                (
                    graph.node_weight(node).unwrap(),
                    graph.edge_weight(edge).unwrap(),
                )
            });
            match pass {
                ReverseDFSPass::Visit => {
                    let current_node = graph.node_weight(current).unwrap();
                    visit_postorder(parent_arg, current_node, state);
                }
                ReverseDFSPass::ExpandAndVisit => {
                    let current_node = graph.node_weight(current).unwrap();
                    let action = visit_preorder(parent_arg, current_node, state)?;
                    if action == GraphTraversalAction::Exclude {
                        continue;
                    }
                    stack.push((ReverseDFSPass::Visit, parent, current));
                    if action == GraphTraversalAction::Continue && expanded.insert(current) {
                        stack.extend(
                            iter_neighbors_rev(graph, current)
                                .filter(|&(edge_idx, _)| {
                                    let edge = graph.edge_weight(edge_idx).unwrap();
                                    match &edge.active_for_page_entry {
                                        None => true,
                                        Some(entry) => active_page_entries
                                            .is_some_and(|entries| entries.contains(entry)),
                                    }
                                })
                                .map(|(edge, child)| {
                                    (ReverseDFSPass::ExpandAndVisit, Some((current, edge)), child)
                                }),
                        );
                    }
                }
            }
        }

        Ok(())
    }
}

type PreBatchIndex = usize;

#[derive(Hash, PartialEq, Eq, Clone, Debug)]
enum PreBatchItem {
    ParallelModule(ResolvedVc<Box<dyn Module>>),
    ParallelReference(PreBatchIndex),
    /// A non-parallel edge to a module. The flag is true for a self-reference.
    NonParallelEdge(ChunkingType, ResolvedVc<Box<dyn Module>>, bool),
}

struct PreBatch {
    items: FxIndexSet<PreBatchItem>,
    chunk_groups: Bitset,
}

impl PreBatch {
    fn new(chunk_groups: Bitset) -> Self {
        Self {
            items: FxIndexSet::default(),
            chunk_groups,
        }
    }
}

struct TraversalState<'l> {
    items: Vec<PreBatchItem>,
    this: &'l mut PreBatches,
}

struct PreBatches {
    boundary_modules: FxHashSet<ResolvedVc<Box<dyn Module>>>,
    batches: Vec<PreBatch>,
    entries: FxHashMap<ResolvedVc<Box<dyn Module>>, PreBatchIndex>,
    single_module_entries: FxIndexSet<ResolvedVc<Box<dyn Module>>>,
}

impl PreBatches {
    fn new() -> Self {
        Self {
            boundary_modules: FxHashSet::default(),
            batches: Vec::new(),
            entries: FxHashMap::default(),
            single_module_entries: FxIndexSet::default(),
        }
    }

    fn ensure_pre_batch_for_module(
        &mut self,
        module: ResolvedVc<Box<dyn Module>>,
        module_chunk_groups: &FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset>,
        queue: &mut VecDeque<(ResolvedVc<Box<dyn Module>>, PreBatchIndex)>,
    ) -> Result<PreBatchIndex> {
        Ok(match self.entries.entry(module) {
            Entry::Vacant(e) => {
                let index = self.batches.len();
                queue.push_back((module, index));
                let chunk_groups = module_chunk_groups
                    .get(&module)
                    .context("all modules need to have chunk group info")?;
                let batch = PreBatch::new((*chunk_groups).clone());
                self.batches.push(batch);
                e.insert(index);
                index
            }
            Entry::Occupied(e) => *e.get(),
        })
    }

    async fn get_pre_batch_items(
        &mut self,
        entry: ResolvedVc<Box<dyn Module>>,
        module_chunk_groups: &FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset>,
        module_graph: &ModuleGraph,
        queue: &mut VecDeque<(ResolvedVc<Box<dyn Module>>, PreBatchIndex)>,
    ) -> Result<Vec<PreBatchItem>> {
        let mut state = TraversalState {
            items: Vec::new(),
            this: self,
        };
        let mut visited = FxHashSet::default();
        module_graph.traverse_edges_dfs(
            std::iter::once(entry),
            &mut state,
            |parent_info, node, state| {
                let ty = parent_info.map_or(
                    &ChunkingType::Parallel {
                        inherit_async: false,
                        hoisted: false,
                    },
                    |(_, ty)| &ty.chunking_type,
                );
                let module = node;
                if matches!(ty, ChunkingType::Emitted { .. }) {
                    // they are handled via module_graph.collected_modules now
                    return Ok(GraphTraversalAction::Exclude);
                }
                if !ty.is_parallel() {
                    state.items.push(PreBatchItem::NonParallelEdge(
                        ty.without_inherit_async(),
                        module,
                        parent_info.is_some_and(|(parent, _)| parent == module),
                    ));
                    return Ok(GraphTraversalAction::Exclude);
                }
                if visited.insert(module) {
                    if parent_info.is_some() && state.this.boundary_modules.contains(&module) {
                        let idx = state.this.ensure_pre_batch_for_module(
                            module,
                            module_chunk_groups,
                            queue,
                        )?;
                        state.items.push(PreBatchItem::ParallelReference(idx));
                        return Ok(GraphTraversalAction::Exclude);
                    }
                    Ok(GraphTraversalAction::Continue)
                } else {
                    Ok(GraphTraversalAction::Exclude)
                }
            },
            |_, node, state| {
                let item = PreBatchItem::ParallelModule(node);
                state.items.push(item);
                Ok(())
            },
            false,
            false,
        )?;
        Ok(state.items)
    }
}

pub async fn compute_module_batches(
    module_graph: Vc<ModuleGraph>,
    _config: &BatchingConfig,
) -> Result<Vc<ModuleBatchesGraph>> {
    let outer_span = tracing::info_span!(
        "compute module batches",
        initial_pre_batch_items = tracing::field::Empty,
        initial_pre_batches = tracing::field::Empty,
        extracted_shared_items = tracing::field::Empty,
        batches = tracing::field::Empty,
        modules = tracing::field::Empty,
        edges = tracing::field::Empty
    );
    let span = outer_span.clone();
    async move {
        let module_graph_vc = module_graph.to_resolved().await?;
        // Batches are keyed by chunk group identity rather than index, see `ModuleBatch::new`.
        let chunk_group_idents = module_graph.chunk_group_info().chunk_group_idents().await?;
        let chunk_group_info = module_graph.chunk_group_info().await?;
        let module_chunk_groups = chunk_group_info.module_chunk_groups.await?;
        let chunk_groups = chunk_group_info.chunk_groups.await?;
        let collected_modules = module_graph.collected_modules().await?;
        let module_graph = module_graph.await?;

        let mut pre_batches = PreBatches::new();

        // Walk the module graph and mark all modules that are boundary modules (referenced from a
        // different chunk group bitmap)
        module_graph.traverse_edges_unordered(|parent, node| {
            if let Some((parent, ty)) = parent {
                let std::collections::hash_set::Entry::Vacant(entry) =
                    pre_batches.boundary_modules.entry(node)
                else {
                    // Already a boundary module, can skip check
                    return Ok(());
                };
                if matches!(ty.chunking_type, ChunkingType::Emitted { .. }) {
                    // they are handled via module_graph.collected_modules now
                    return Ok(());
                } else if ty.chunking_type.is_parallel() {
                    let parent_chunk_groups = module_chunk_groups
                        .get(&parent)
                        .context("all modules need to have chunk group info")?;
                    let chunk_groups = module_chunk_groups
                        .get(&node)
                        .context("all modules need to have chunk group info")?;
                    if parent_chunk_groups != chunk_groups {
                        // This is a boundary module
                        entry.insert();
                    }
                } else {
                    entry.insert();
                }
            }
            Ok(())
        })?;

        // All entries are boundary modules too
        for chunk_group in chunk_groups.iter() {
            pre_batches.boundary_modules.extend(chunk_group.entries());
        }

        // All collected modules are boundary modules too
        pre_batches.boundary_modules.extend(
            collected_modules
                .values()
                .flatten()
                .flat_map(|(_, ms)| ms.iter().map(|(_, m)| *m)),
        );

        // Pre batches would be incorrect with cycles, so we need to opt-out of pre batches for
        // cycles that include boundary modules
        module_graph.traverse_cycles(
            |ref_data| ref_data.chunking_type.is_parallel(),
            |cycle| {
                if cycle.len() > 1
                    && cycle
                        .iter()
                        .any(|node| pre_batches.boundary_modules.contains(node))
                {
                    pre_batches
                        .boundary_modules
                        .extend(cycle.iter().map(|node| **node));
                }
                Ok(())
            },
        )?;

        let mut queue: VecDeque<(ResolvedVc<Box<dyn Module>>, PreBatchIndex)> = VecDeque::new();

        let mut chunk_group_indices_with_merged_children = FxHashSet::default();

        // Start with the entries...
        for chunk_group in chunk_groups.iter() {
            for entry in chunk_group.entries() {
                pre_batches.ensure_pre_batch_for_module(entry, &module_chunk_groups, &mut queue)?;
            }
            if let Some(parent) = chunk_group.get_merged_parent() {
                chunk_group_indices_with_merged_children.insert(parent);
            }
        }
        // ...and all collected modules
        for entry in collected_modules
            .values()
            .flatten()
            .flat_map(|(_, ms)| ms.iter().map(|(_, m)| *m))
        {
            pre_batches.ensure_pre_batch_for_module(entry, &module_chunk_groups, &mut queue)?;
        }

        let mut initial_pre_batch_items = 0;
        // Fill all pre batches
        while let Some((chunkable_module, idx)) = queue.pop_front() {
            let items = pre_batches
                .get_pre_batch_items(
                    chunkable_module,
                    &module_chunk_groups,
                    &module_graph,
                    &mut queue,
                )
                .await?;
            initial_pre_batch_items += items.len();
            let batch = &mut pre_batches.batches[idx];
            batch.items.extend(items);
        }
        span.record("initial_pre_batch_items", initial_pre_batch_items);
        span.record("initial_pre_batches", pre_batches.batches.len());

        // Figure out the order of all merged groups
        let mut ordered_entries: Vec<Option<EntriesList>> = vec![None; chunk_groups.len()];
        for (i, chunk_group) in chunk_groups.iter().enumerate() {
            if !chunk_group_indices_with_merged_children.contains(&i) {
                continue;
            }
            let mut merged_modules: FxHashMap<ChunkingType, FxIndexSet<_>> = FxHashMap::default();
            let chunk_group_key = chunk_group.key();
            let mut stack = ordered_entries[i]
                .as_ref()
                .map_or_else(
                    || Either::Left(chunk_group.entries()),
                    |v| Either::Right(v.0.iter().copied()),
                )
                .map(|module| {
                    let idx = *pre_batches
                        .entries
                        .get(&module)
                        .context("could not prebatch for module")?;
                    Ok((idx, 0))
                })
                .collect::<Result<Vec<_>>>()?;
            stack.reverse();
            let mut visited = FxHashSet::default();
            while let Some((idx, mut pos)) = stack.pop() {
                let batch = &pre_batches.batches[idx];
                while let Some(item) = batch.items.get_index(pos) {
                    match item {
                        PreBatchItem::ParallelModule(_) => {}
                        PreBatchItem::ParallelReference(other_idx) => {
                            if visited.insert(*other_idx) {
                                stack.push((idx, pos + 1));
                                stack.push((*other_idx, 0));
                                break;
                            }
                        }
                        PreBatchItem::NonParallelEdge(chunking_type, module, is_self_reference) => {
                            // An isolated merged self-reference doesn't create a nested merged
                            // group from the merged group it is an entry of (see
                            // `isolated_merged_chunk_group_parents` in `chunk_group_info`).
                            let is_nested_self_reference = *is_self_reference
                                && matches!(
                                    chunking_type,
                                    ChunkingType::Isolated {
                                        merge_tag: Some(merge_tag),
                                        ..
                                    } if is_isolated_merged_chunk_group_with_tag(
                                        &chunk_group_key,
                                        merge_tag,
                                    )
                                )
                                && chunk_group.entries().any(|entry| entry == *module);
                            if chunking_type.is_merged() && !is_nested_self_reference {
                                merged_modules
                                    .entry(chunking_type.clone())
                                    .or_default()
                                    .insert(*module);
                            }
                        }
                    }
                    pos += 1;
                }
            }
            if !merged_modules.is_empty() {
                for (ty, merged_modules) in merged_modules {
                    let chunk_group_key = match ty {
                        ChunkingType::Isolated {
                            merge_tag: Some(merge_tag),
                            ..
                        } => ChunkGroupKey::IsolatedMerged {
                            parent: i.into(),
                            merge_tag: merge_tag.clone(),
                        },
                        ChunkingType::Shared {
                            merge_tag: Some(merge_tag),
                            ..
                        } => ChunkGroupKey::SharedMerged {
                            parent: i.into(),
                            merge_tag: merge_tag.clone(),
                        },
                        _ => unreachable!(),
                    };
                    let idx = chunk_group_info
                        .chunk_group_keys
                        .get_index_of(&chunk_group_key)
                        .context("could not find chunk group key for merged chunk group")?;
                    ordered_entries[idx] = Some(EntriesList(merged_modules.into()));
                }
            }
        }

        // Create a map of parallel module to the batches they are contained in.
        let mut parallel_module_to_pre_batch: FxIndexMap<_, Vec<PreBatchIndex>> =
            FxIndexMap::default();

        // Modules that are only referenced via `ChunkingType::PerEntry` (i.e. collecting
        // modules). They are chunked once per entry group via
        // `ChunkGroupContentInner::collecting_modules`, so their chunk item depends on the entry
        // group and can't be represented in an entry-independent, shared `ModuleBatchGroup`.
        // They still need to be in `single_module_entries` because the graph edges below
        // reference them by index.
        let mut per_entry_modules: FxHashSet<ResolvedVc<Box<dyn Module>>> = FxHashSet::default();

        // Fill the map and also fill up the single_module_entries
        for (idx, pre_batch) in pre_batches.batches.iter().enumerate() {
            for item in &pre_batch.items {
                match item {
                    PreBatchItem::ParallelModule(module) => {
                        parallel_module_to_pre_batch
                            .entry(*module)
                            .or_default()
                            .push(idx);
                    }
                    PreBatchItem::NonParallelEdge(ty, module, _) => {
                        if !pre_batches.entries.contains_key(module) {
                            pre_batches.single_module_entries.insert(*module);
                        }
                        if matches!(ty, ChunkingType::PerEntry) {
                            per_entry_modules.insert(*module);
                        }
                    }
                    PreBatchItem::ParallelReference(_) => {}
                }
            }
        }

        // We never want a module to occur in multiple batches.

        let mut extracted_shared_items = 0;
        // Extract shared modules into separate batches
        for i in 0..parallel_module_to_pre_batch.len() {
            let (&module, batches) = parallel_module_to_pre_batch
                .get_index(i)
                .context("could not find parallel module to pre batch index")?;
            if batches.len() > 1 {
                // Create a new batch for the shared modules
                let batches_with_item_index = batches
                    .iter()
                    .map(|&idx| {
                        let batch_items = &pre_batches.batches[idx].items;
                        let item_idx = batch_items
                            .get_index_of(&PreBatchItem::ParallelModule(module))
                            .context("could not find batch item index for parallel module")?;
                        Ok((idx, item_idx))
                    })
                    .collect::<Result<Vec<_>>>()?;
                let mut selected_items = 1;
                fn get_item_at(
                    pre_batches: &PreBatches,
                    batch_idx: PreBatchIndex,
                    item_idx: usize,
                ) -> Option<&PreBatchItem> {
                    pre_batches.batches[batch_idx].items.get_index(item_idx)
                }
                // Select more matching items that are equal in all batches that contain the shared
                // module(s)
                loop {
                    if let Some(PreBatchItem::ParallelModule(next_module)) = get_item_at(
                        &pre_batches,
                        batches_with_item_index[0].0,
                        batches_with_item_index[0].1 + selected_items,
                    ) && parallel_module_to_pre_batch
                        .get(next_module)
                        .context("could not find pre batch for parallel module")?
                        .len()
                        == batches.len()
                        && batches_with_item_index[1..]
                            .iter()
                            .all(|&(batch_idx, item_idx)| {
                                get_item_at(&pre_batches, batch_idx, item_idx + selected_items)
                                    == Some(&PreBatchItem::ParallelModule(*next_module))
                            })
                    {
                        selected_items += 1;
                        continue;
                    }
                    break;
                }
                extracted_shared_items += selected_items;

                // Check if a batch is completely selected. In that case we can replace all other
                // occurrences with a reference to that batch
                let exact_match = batches_with_item_index
                    .iter()
                    .find(|&&(batch_idx, item_idx)| {
                        item_idx == 0
                            && pre_batches.batches[batch_idx].items.len() == selected_items
                    });
                if let Some(&(exact_match, _)) = exact_match {
                    // Replace all other occurrences with a reference to the exact match
                    for &(batch_index, item_start) in batches_with_item_index.iter() {
                        if batch_index != exact_match {
                            pre_batches.batches[batch_index].items.splice(
                                item_start..item_start + selected_items,
                                std::iter::once(PreBatchItem::ParallelReference(exact_match)),
                            );
                        }
                    }
                    for item in pre_batches.batches[exact_match].items.iter() {
                        if let PreBatchItem::ParallelModule(module) = item {
                            parallel_module_to_pre_batch
                                .get_mut(module)
                                .context("could not find pre batch for parallel module")?
                                .clear();
                        }
                    }
                } else {
                    // Create a new batch of the shared part and replace all occurrences with a
                    // reference to that batch
                    let first_batch_index = batches_with_item_index[0].0;
                    let first_batch_item_index = batches_with_item_index[0].1;
                    let new_batch_index = pre_batches.batches.len();
                    let mut new_batch =
                        PreBatch::new(pre_batches.batches[first_batch_index].chunk_groups.clone());
                    new_batch
                        .items
                        .extend(pre_batches.batches[first_batch_index].items.splice(
                            first_batch_item_index..first_batch_item_index + selected_items,
                            std::iter::once(PreBatchItem::ParallelReference(new_batch_index)),
                        ));
                    for item in new_batch.items.iter() {
                        if let PreBatchItem::ParallelModule(module) = item {
                            parallel_module_to_pre_batch
                                .get_mut(module)
                                .context("could not find pre batch for parallel module")?
                                .clear();
                        }
                    }
                    pre_batches.batches.push(new_batch);
                    for &(batch_index, item_start) in batches_with_item_index[1..].iter() {
                        pre_batches.batches[batch_index].items.splice(
                            item_start..item_start + selected_items,
                            std::iter::once(PreBatchItem::ParallelReference(new_batch_index)),
                        );
                    }
                }
            }
        }
        span.record("extracted_shared_items", extracted_shared_items);

        // Now every module is only in one batch

        let mut edges_count = 0;

        // Since batches can only have references followed by a list of parallel chunkable modules,
        // we need to split batches that have modules before references.
        for i in 0..pre_batches.batches.len() {
            let items = take(&mut pre_batches.batches[i].items);
            let mut new_items =
                FxIndexSet::with_capacity_and_hasher(items.len(), Default::default());
            enum Mode {
                ParallelChunkableModule,
                Other,
            }
            let mut mode = Mode::Other;
            for item in items {
                let chunkable_module = if let PreBatchItem::ParallelModule(module) = &item {
                    ResolvedVc::try_downcast::<Box<dyn ChunkableModule>>(*module)
                } else {
                    None
                };
                let item = if let PreBatchItem::ParallelModule(module) = item {
                    if chunkable_module.is_some() {
                        PreBatchItem::ParallelModule(module)
                    } else {
                        pre_batches.single_module_entries.insert(module);
                        PreBatchItem::NonParallelEdge(
                            ChunkingType::Parallel {
                                inherit_async: false,
                                hoisted: false,
                            },
                            module,
                            false,
                        )
                    }
                } else {
                    item
                };
                match (&mode, chunkable_module) {
                    (_, Some(_)) => {
                        mode = Mode::ParallelChunkableModule;
                        new_items.insert(item);
                    }
                    (Mode::Other, _) => {
                        edges_count += 1;
                        new_items.insert(item);
                    }
                    (Mode::ParallelChunkableModule, _) => {
                        // Split the batch
                        let idx = pre_batches.batches.len();
                        let mut new_batch =
                            PreBatch::new(pre_batches.batches[i].chunk_groups.clone());
                        new_batch.items.extend(new_items.drain(..));
                        pre_batches.batches.push(new_batch);
                        edges_count += 1;
                        new_items.insert(PreBatchItem::ParallelReference(idx));
                        if chunkable_module.is_some() {
                            new_items.insert(item);
                        } else {
                            edges_count += 1;
                            mode = Mode::Other;
                            new_items.insert(item);
                        }
                    }
                }
            }
            pre_batches.batches[i].items = new_items;
        }
        span.record("pre_batches", pre_batches.batches.len());

        // Now batches are in the correct shape. We can create the real batches and the graph.

        // Create the graph
        let mut graph: DiGraph<ModuleOrBatch, ModuleBatchesGraphEdge, u32> =
            petgraph::graph::DiGraph::with_capacity(
                pre_batches.batches.len() + pre_batches.single_module_entries.len(),
                edges_count,
            );

        // Create the Vc<ModuleBatch> instances
        let batches = pre_batches
            .batches
            .iter_mut()
            .enumerate()
            .map(async |(i, pre_batch)| {
                let mut modules = pre_batch.items.iter().filter_map(|item| {
                    if let PreBatchItem::ParallelModule(module) = item {
                        ResolvedVc::try_downcast(*module)
                    } else {
                        None
                    }
                });
                let Some(first) = modules.next() else {
                    return Ok(ModuleOrBatch::None(i));
                };
                if let Some(second) = modules.next() {
                    let modules = [first, second]
                        .into_iter()
                        .chain(modules)
                        .collect::<Box<[_]>>();
                    let chunk_group_ident = ChunkGroupIdentSet::from_bitset(
                        module_graph_vc,
                        &pre_batch.chunk_groups,
                        &chunk_group_idents,
                    )?;
                    let batch = ModuleBatch::new(modules, Some(chunk_group_ident));
                    Ok(ModuleOrBatch::Batch(batch.to_resolved().await?))
                } else {
                    Ok(ModuleOrBatch::Module(ResolvedVc::upcast(first)))
                }
            })
            .try_join()
            .await?;

        let batch_first_modules = pre_batches
            .batches
            .iter()
            .zip(&batches)
            .filter_map(|(pre_batch, item)| {
                let ModuleOrBatch::Batch(batch) = item else {
                    return None;
                };
                pre_batch.items.iter().find_map(|item| match item {
                    PreBatchItem::ParallelModule(module)
                        if ResolvedVc::try_downcast::<Box<dyn ChunkableModule>>(*module)
                            .is_some() =>
                    {
                        Some((*batch, *module))
                    }
                    _ => None,
                })
            })
            .collect();

        // Create the batch groups by grouping batches with the same chunk groups
        let mut batch_groups: FxHashMap<_, Vec<_>> = FxHashMap::default();
        for (i, pre_batch) in pre_batches.batches.iter().enumerate() {
            let key = BuildHasherDefault::<FxHasher>::default().prehash(&pre_batch.chunk_groups);
            let batch = batches[i];
            batch_groups.entry(key).or_default().push(batch);
        }
        for &module in &pre_batches.single_module_entries {
            // Modules referenced via `ChunkingType::PerEntry` are chunked per entry group and
            // must not become part of a (shared, entry-independent) batch group. See
            // `per_entry_modules` above.
            if per_entry_modules.contains(&module) {
                continue;
            }
            let chunk_groups = module_chunk_groups
                .get(&module)
                .context("all modules need to have chunk group info")?;
            let key = BuildHasherDefault::<FxHasher>::default().prehash(chunk_groups);
            batch_groups
                .entry(key)
                .or_default()
                .push(ModuleOrBatch::Module(module));
        }

        // Put the items of every batch group into a canonical order: by the ident of the item (of
        // its first module, for a batch). The order they are in here is the order in which the
        // pre batches were created, which follows the order of the chunk groups and of the first
        // occurrence of a module in them. One added import can move an unrelated module in that
        // order. `ModuleBatchGroup::new` is keyed by the ordered list, so a reordered group is a
        // new group for every chunk group that contains it, though it holds the same modules.
        for items in batch_groups.values_mut() {
            if items.len() < 2 {
                continue;
            }
            let mut keyed = items
                .drain(..)
                .map(async |item| {
                    let key = match item.ident_strings().await? {
                        IdentStrings::None => None,
                        IdentStrings::Single(name) => Some(name),
                        IdentStrings::Multiple(names) => names.first().cloned(),
                    };
                    Ok((key, item))
                })
                .try_join()
                .await?;
            keyed.sort_by(|(a, _), (b, _)| a.cmp(b));
            items.extend(keyed.into_iter().map(|(_, item)| item));
        }

        // Create the batch group instances
        let batch_groups = batch_groups
            .into_iter()
            .map(async |(key, items)| {
                if items.len() == 1 {
                    anyhow::Ok(Either::Left(std::iter::empty()))
                } else {
                    let chunk_group_ident = ChunkGroupIdentSet::from_bitset(
                        module_graph_vc,
                        &key,
                        &chunk_group_idents,
                    )?;
                    let batch_group = ModuleBatchGroup::new(items.clone(), chunk_group_ident)
                        .to_resolved()
                        .await?;
                    Ok(Either::Right(
                        items.into_iter().map(move |item| (item, batch_group)),
                    ))
                }
            })
            .join()
            .await
            .into_iter()
            .flatten_ok()
            .collect::<Result<FxHashMap<_, _>>>()?;

        // Insert batches into the graph and store the NodeIndices
        let mut batches_count = 0;
        let mut modules_count = 0;
        let batch_indices = batches
            .into_iter()
            .map(|batch| {
                match &batch {
                    ModuleOrBatch::Batch(_) => batches_count += 1,
                    ModuleOrBatch::Module(_) => modules_count += 1,
                    ModuleOrBatch::None(_) => {}
                }
                graph.add_node(batch)
            })
            .collect::<Vec<_>>();

        // Also insert single modules into the graph and store the NodeIndices
        let single_module_indices = pre_batches
            .single_module_entries
            .iter()
            .map(|module| graph.add_node(ModuleOrBatch::Module(*module)))
            .collect::<Vec<_>>();

        span.record("batches", batches_count);
        modules_count += pre_batches.single_module_entries.len();
        span.record("modules", modules_count);
        span.record("edges", edges_count);

        // Build a module -> NodeIndex lookup for all modules in the graph
        let mut module_to_node: FxHashMap<ResolvedVc<Box<dyn Module>>, NodeIndex> =
            FxHashMap::default();
        for (module, batches) in &parallel_module_to_pre_batch {
            // The values in parallel_module_to_pre_batch are guaranteed to be empty or contain
            // exactly one batch index.
            if let Some(&first_batch) = batches.first() {
                module_to_node.insert(*module, batch_indices[first_batch]);
            }
        }
        for (idx, module) in pre_batches.single_module_entries.iter().enumerate() {
            module_to_node.insert(*module, single_module_indices[idx]);
        }

        // Add all the edges to the graph
        for (i, pre_batch) in pre_batches.batches.into_iter().enumerate() {
            let index = batch_indices[i];
            let items = pre_batch.items;
            for item in items {
                match item {
                    PreBatchItem::ParallelReference(idx) => {
                        graph.add_edge(
                            index,
                            batch_indices[idx],
                            ModuleBatchesGraphEdge {
                                ty: ChunkingType::Parallel {
                                    inherit_async: false,
                                    hoisted: false,
                                },
                                module: None,
                                active_for_page_entry: None,
                            },
                        );
                    }
                    PreBatchItem::NonParallelEdge(ty, module, _) => {
                        if matches!(ty, ChunkingType::Emitted { .. }) {
                            // they are handled via collected_modules now
                            continue;
                        }
                        if let Some(batch) = pre_batches.entries.get(&module).copied() {
                            graph.add_edge(
                                index,
                                batch_indices[batch],
                                ModuleBatchesGraphEdge {
                                    ty,
                                    module: Some(module),
                                    active_for_page_entry: None,
                                },
                            );
                            continue;
                        }
                        let idx = pre_batches
                            .single_module_entries
                            .get_index_of(&module)
                            .context("could not find single module entry index")?;
                        let idx = single_module_indices[idx];
                        graph.add_edge(
                            index,
                            idx,
                            ModuleBatchesGraphEdge {
                                ty,
                                module: Some(module),
                                active_for_page_entry: None,
                            },
                        );
                    }
                    PreBatchItem::ParallelModule(_) => {}
                }
            }
        }

        debug_assert_eq!(graph.capacity().0, graph.node_count());
        debug_assert_eq!(graph.capacity().1, graph.edge_count());

        // Add collected reference edges (conditional on page entry)
        for (collecting_module, refs) in &collected_modules {
            for (entry_modules, refs) in refs {
                let source_node = *module_to_node
                    .get(collecting_module)
                    .context("could not find single module entry index")?;
                for (ref_data, target_module) in refs {
                    if let Some(batch) = pre_batches.entries.get(target_module).copied() {
                        for entry_module in entry_modules {
                            graph.add_edge(
                                source_node,
                                batch_indices[batch],
                                ModuleBatchesGraphEdge {
                                    ty: ref_data.chunking_type.clone(),
                                    module: Some(*target_module),
                                    active_for_page_entry: Some(*entry_module),
                                },
                            );
                        }
                        continue;
                    }
                    let idx = pre_batches
                        .single_module_entries
                        .get_index_of(target_module)
                        .context("could not find single module entry index")?;
                    let idx = single_module_indices[idx];
                    for entry_module in entry_modules {
                        graph.add_edge(
                            source_node,
                            idx,
                            ModuleBatchesGraphEdge {
                                ty: ref_data.chunking_type.clone(),
                                module: Some(*target_module),
                                active_for_page_entry: Some(*entry_module),
                            },
                        );
                    }
                }
            }
        }

        // Find the NodeIndices for our entries of the graph
        let mut entries = FxHashMap::default();
        for chunk_group in chunk_groups.iter() {
            for module in chunk_group.entries() {
                if let Some(batch) = pre_batches.entries.get(&module).copied() {
                    entries.insert(module, batch_indices[batch]);
                    continue;
                }
                let idx = pre_batches
                    .single_module_entries
                    .get_index_of(&module)
                    .context("could not find single module entry index")?;
                let idx = single_module_indices[idx];
                entries.insert(module, idx);
            }
        }

        Ok(ModuleBatchesGraph {
            graph: TracedDiGraph(graph),
            entries,
            batch_groups,
            batch_first_modules,
            ordered_entries,
        }
        .cell())
    }
    .instrument(outer_span)
    .await
}
