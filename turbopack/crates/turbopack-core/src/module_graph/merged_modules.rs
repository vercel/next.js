use std::{
    cmp::Reverse,
    collections::{VecDeque, hash_map::Entry},
    hash::{BuildHasher, Hash},
};

use anyhow::{Context, Result, bail};
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};
use tracing::Instrument;
use turbo_bitset::Bitset;
use turbo_tasks::{FxIndexMap, FxIndexSet, ResolvedVc, TryFlatJoinIterExt, TryJoinIterExt, Vc};

use crate::{
    chunk::{
        ChunkableModule, ChunkingType, MergeableModule, MergeableModuleExposure, MergeableModules,
        MergeableModulesExposed,
    },
    module::Module,
    module_graph::{GraphTraversalAction, ModuleGraph, RefData, SingleModuleGraphNode},
    resolve::ExportUsage,
};

#[turbo_tasks::value(transparent, cell = "keyed")]
#[allow(clippy::type_complexity)]
pub struct MergedModulesReplacements(
    FxHashMap<ResolvedVc<Box<dyn Module>>, Option<ResolvedVc<Box<dyn ChunkableModule>>>>,
);

#[turbo_tasks::value(transparent, cell = "keyed")]
#[allow(clippy::type_complexity)]
pub struct MergedModulesOriginalModules(
    FxHashMap<ResolvedVc<Box<dyn Module>>, ResolvedVc<Box<dyn Module>>>,
);

#[turbo_tasks::value]
pub struct MergedModuleInfo {
    /// A map of modules describing how they participate in module merging:
    /// - Not present: the module is not affected by merging and a regular chunk item should be
    ///   created for it.
    /// - Present with `Some(replacement)`: the module should be replaced with the given merged
    ///   module when creating a chunk item.
    /// - Present with `None`: the module is already included in some other merged module returned
    ///   by a `Some(replacement)` entry and no chunk item should be created for it.
    pub replacements: ResolvedVc<MergedModulesReplacements>,
    /// A map of replacement modules to their corresponding chunk group info (which is the same as
    /// the chunk group info of the original module it replaced).
    pub replacements_to_original: ResolvedVc<MergedModulesOriginalModules>,
}

impl MergedModuleInfo {
    /// Returns the merging decision for the given module:
    /// - `None`: the module is not affected by merging, keep it as-is.
    /// - `Some(None)`: the module is already included in another merged module, skip it.
    /// - `Some(Some(replacement))`: the module should be replaced with `replacement`.
    pub async fn should_replace_module(
        &self,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Option<Option<ResolvedVc<Box<dyn ChunkableModule>>>>> {
        Ok(self.replacements.get(&module).await?.as_deref().copied())
    }

    /// Returns the original module for the given replacement module (useful for retrieving the
    /// chunk group info).
    pub async fn get_original_module(
        &self,
        module: ResolvedVc<Box<dyn Module>>,
    ) -> Result<Option<ResolvedVc<Box<dyn Module>>>> {
        Ok(self
            .replacements_to_original
            .get(&module)
            .await?
            .as_deref()
            .copied())
    }
}

/// Assigns each distinct bitmap a dense id, starting at 0, so that callers can hash and compare a
/// `u32` instead of a whole bitmap. Equal bitmaps get the same id. Returns the id of every key and
/// the number of distinct bitmaps.
fn intern_bitmaps<'a, K: Eq + Hash>(
    entries: impl IntoIterator<Item = (K, &'a Bitset)>,
    capacity: usize,
) -> (FxHashMap<K, u32>, usize) {
    let mut ids: FxHashMap<&'a Bitset, u32> = FxHashMap::default();
    let mut result = FxHashMap::with_capacity_and_hasher(capacity, Default::default());
    for (key, bitmap) in entries {
        let next_id = ids.len() as u32;
        result.insert(key, *ids.entry(bitmap).or_insert(next_id));
    }
    (result, ids.len())
}

/// Merges maps of sets into one map. The result is exactly what extending an empty map with each
/// part in order gives (`result.entry(key).or_default().extend(set)`): keys in order of first
/// appearance, and each key's set extended part by part. Disjoint key shards are merged in
/// parallel, and the first set of each key is moved rather than copied. With a single shard, the
/// parts are merged serially into the first part instead.
fn merge_index_maps_of_sets<K, V>(
    parts: Vec<FxIndexMap<K, FxIndexSet<V>>>,
    shard_count: usize,
) -> FxIndexMap<K, FxIndexSet<V>>
where
    K: Hash + Eq + Send + Sync,
    V: Hash + Eq + Send + Sync,
{
    /// Entries of one shard from one part, with each key's position (part index, index in part).
    type Bucket<K, V> = Vec<((usize, usize), K, FxIndexSet<V>)>;

    let shard_count = shard_count.max(1);
    if shard_count == 1 {
        let mut parts = parts.into_iter();
        let Some(mut result) = parts.next() else {
            return FxIndexMap::default();
        };
        let rest = parts.collect::<Vec<_>>();
        result.reserve(rest.iter().map(|part| part.len()).sum());
        for part in rest {
            for (key, set) in part {
                match result.entry(key) {
                    indexmap::map::Entry::Occupied(mut e) => e.get_mut().extend(set),
                    indexmap::map::Entry::Vacant(e) => {
                        e.insert(set);
                    }
                }
            }
        }
        return result;
    }
    // Use the high bits of the hash, so the keys of one shard don't all share the low bits that the
    // per-shard hash tables use for bucket selection.
    let shard_of =
        |key: &K| ((FxBuildHasher.hash_one(key) as u128 * shard_count as u128) >> 64) as usize;

    // Split every part into per-shard buckets.
    let bucketed: Vec<Vec<Bucket<K, V>>> = turbo_tasks::parallel::map_collect_owned(
        parts.into_iter().enumerate().collect::<Vec<_>>(),
        |(part_idx, part)| {
            let mut buckets: Vec<Bucket<K, V>> = (0..shard_count).map(|_| Vec::new()).collect();
            for (i, (key, set)) in part.into_iter().enumerate() {
                buckets[shard_of(&key)].push(((part_idx, i), key, set));
            }
            buckets
        },
    );

    // Regroup by shard, keeping the part order.
    let mut per_shard: Vec<Vec<Bucket<K, V>>> = (0..shard_count)
        .map(|_| Vec::with_capacity(bucketed.len()))
        .collect();
    for buckets in bucketed {
        for (shard, bucket) in buckets.into_iter().enumerate() {
            per_shard[shard].push(bucket);
        }
    }

    // Merge each shard. A key's first position is where the serial merge would insert it.
    let merged: Vec<Bucket<K, V>> =
        turbo_tasks::parallel::map_collect_owned(per_shard, |buckets| {
            let mut map: FxIndexMap<K, ((usize, usize), FxIndexSet<V>)> = FxIndexMap::default();
            for bucket in buckets {
                for (pos, key, set) in bucket {
                    if let Some((_, existing)) = map.get_mut(&key) {
                        existing.extend(set);
                    } else {
                        map.insert(key, (pos, set));
                    }
                }
            }
            map.into_iter()
                .map(|(key, (pos, set))| (pos, key, set))
                .collect::<Vec<_>>()
        });

    let mut all = merged.into_iter().flatten().collect::<Vec<_>>();
    // Each shard's output is already sorted by position (keys are inserted on first sight, in
    // position order), so a stable sort merges these runs instead of sorting from scratch.
    // Positions are unique, so stability doesn't change the result.
    all.sort_by_key(|(pos, _, _)| *pos);
    all.into_iter().map(|(_, key, set)| (key, set)).collect()
}

/// A module currently being visited while collecting the execution traces of a chunk group.
struct ListTraversalAncestor {
    /// The merge bitmap id of the module, `None` for the root of the traversal.
    bitmap: Option<u32>,
    /// The number of modules visited in post order when this module was entered.
    enter_position: usize,
    /// The post order position of the last child visited so far.
    last_child_position: Option<usize>,
}

/// The state of the traversal collecting the execution traces of a chunk group.
#[derive(Default)]
struct ListTraversal {
    /// The modules currently being visited, the ancestors of the current module. The first entry
    /// stands for the root of the traversal.
    ancestors: Vec<ListTraversalAncestor>,
    /// The number of modules visited in post order so far.
    position: usize,
    /// The execution context of the current traversal. The modules referenced by non-hoisted
    /// references are traversed separately, each in a new execution context, as they might be
    /// executed at a later point.
    execution_context: u32,
    /// The modules referenced by non-hoisted references, traversed after the current traversal.
    non_hoisted_references: VecDeque<ResolvedVc<Box<dyn Module>>>,
    /// Non-hoisted references (module, parent) between modules with the same bitmap.
    #[allow(clippy::type_complexity)]
    same_bitmap_non_hoisted_references:
        Vec<(ResolvedVc<Box<dyn Module>>, ResolvedVc<Box<dyn Module>>)>,
    /// This is necessary to have the correct order with cycles: a `a -> b -> a` graph would
    /// otherwise be visited as `b->a`, `a->b`, leading to the list `a, b` which is not execution
    /// order.
    visited: FxHashSet<ResolvedVc<Box<dyn Module>>>,
}

impl ListTraversal {
    /// Starts a new traversal (of the chunk group entries, or of a module referenced by a
    /// non-hoisted reference) in a new execution context.
    fn start(&mut self) {
        self.execution_context += 1;
        self.ancestors.clear();
        self.ancestors.push(ListTraversalAncestor {
            bitmap: None,
            enter_position: self.position,
            last_child_position: None,
        });
    }
}

/// Determine which modules can be merged together:
/// - if all chunks execute a sequence of modules in the same order, they can be merged together and
///   treated as one.
/// - if a merged module has an incoming edge not contained in the group, it has to expose its
///   exports into the module cache.
pub async fn compute_merged_modules(module_graph: Vc<ModuleGraph>) -> Result<Vc<MergedModuleInfo>> {
    let span_outer = tracing::info_span!(
        "compute merged modules",
        module_count = tracing::field::Empty,
        visit_count = tracing::field::Empty,
        merged_groups = tracing::field::Empty,
        included_modules = tracing::field::Empty
    );

    let span = span_outer.clone();
    async move {
        let async_module_info = module_graph.async_module_info();
        let chunk_group_info = module_graph.chunk_group_info().await?;
        let all_chunk_groups = chunk_group_info.chunk_groups.await?;
        let module_graph = module_graph.await?;

        let graphs = &module_graph.graphs;
        let module_count = graphs.iter().map(|g| g.graph.node_count()).sum::<usize>();
        span.record("module_count", module_count);

        // Use all entries from all graphs
        let entries = module_graph
            .all_chunk_group_entry_modules()
            .collect::<Vec<_>>();

        // First, rank every module in reverse postorder, so that a module is visited after the
        // modules importing it. The ranks from the entries of the graph are shared with other
        // analyses of this graph (e.g. the chunk group info).
        let module_rank = {
            let _inner_span = tracing::info_span!("compute reverse postorder").entered();
            module_graph.entry_ranks()?
        };

        // For each module, the indices in the bitmap store which merge group entry modules
        // transitively import that module. The bitmap can be treated as an opaque value, merging
        // all modules with the same bitmap.
        let mut module_merged_groups: FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset> =
            FxHashMap::with_capacity_and_hasher(module_count, Default::default());
        // Entries that started a new merge group for some deopt reason
        let mut entry_modules =
            FxHashSet::with_capacity_and_hasher(module_count, Default::default());

        let inner_span = tracing::info_span!("collect mergeable modules");
        let mergeable = module_graph
            .iter_reachable_nodes()?
            .map(async |(idx, node)| {
                match node {
                    SingleModuleGraphNode::Module(module) => {
                        // Read the eagerly-resolved `is_mergeable` from the graph. The graph must
                        // be built with `ModuleGraphOptions::include_mergeable` (we enable it
                        // wherever the chunking context merges modules), so a missing value is a
                        // misconfigured graph; `node_is_mergeable` bails rather than silently
                        // treating everything as non-mergeable.
                        // Tracked read: the producing task was resolved at graph construction, so
                        // this is cheap while still depending on the value correctly.
                        let is_mergeable = module_graph
                            .node_is_mergeable(idx)?
                            .context("Module nodes always have mergeability when collected")?;
                        Ok(is_mergeable.await?.then_some(*module))
                    }
                    // VisitedModule nodes belong to a parent graph; their mergeability was already
                    // accounted for there.
                    SingleModuleGraphNode::VisitedModule { .. } => Ok(None),
                }
            })
            .try_flat_join()
            .instrument(inner_span)
            .await?
            .into_iter()
            .collect::<FxHashSet<_>>();

        // Pre-fetch async status for all mergeable modules using keyed access to avoid
        // reading the full AsyncModulesInfo set during the synchronous traversal below.
        let inner_span = tracing::info_span!("pre-fetch async module status");
        let async_modules: FxHashSet<_> = mergeable
            .iter()
            .map(async |&module| Ok(async_module_info.is_async(module).await?.then_some(module)))
            .try_flat_join()
            .instrument(inner_span)
            .await?
            .into_iter()
            .collect();

        let inner_span = tracing::info_span!("fixed point traversal").entered();

        let mut next_index = 0u32;
        let visit_count = module_graph.traverse_edges_fixed_point_with_priority(
            entries
                .iter()
                .map(|e| {
                    Ok((
                        *e,
                        Reverse(*module_rank.get(e).context("Module rank not found")?),
                    ))
                })
                .collect::<Result<Vec<_>>>()?,
            &mut (),
            |parent_info: Option<(ResolvedVc<Box<dyn Module>>, &'_ RefData, _)>,
             node: ResolvedVc<Box<dyn Module>>,
             _,
             _|
             -> Result<GraphTraversalAction> {
                // On the down traversal, establish which edges are mergeable and set the list
                // indices.
                let (parent_module, hoisted) =
                    parent_info.map_or((None, false), |(node, ty, _)| {
                        (
                            Some(node),
                            match &ty.chunking_type {
                                ChunkingType::Parallel { hoisted, .. } => *hoisted,
                                _ => false,
                            },
                        )
                    });
                let module = node;

                Ok(if parent_module.is_some_and(|p| p == module) {
                    // A self-reference
                    GraphTraversalAction::Skip
                } else if hoisted
                    && let Some(parent_module) = parent_module
                    && mergeable.contains(&parent_module)
                    && mergeable.contains(&module)
                    && !async_modules.contains(&parent_module)
                    && !async_modules.contains(&module)
                {
                    // ^ TODO technically we could merge a sync child into an async parent

                    // A hoisted reference from a mergeable module to a non-async mergeable
                    // module, inherit bitmaps from parent.
                    module_merged_groups.entry(node).or_default();
                    let [Some(parent_merged_groups), Some(current_merged_groups)] =
                        module_merged_groups.get_disjoint_mut([&parent_module, &node])
                    else {
                        // All modules are inserted in the previous iteration
                        bail!("unreachable except for eventual consistency");
                    };

                    // On the initial visit, `union_with` copies the parent's bitmap.
                    if current_merged_groups.union_with(parent_merged_groups) {
                        // Added bits from parent, continue traversal because changed
                        GraphTraversalAction::Continue
                    } else {
                        // Unchanged, no need to forward to children
                        GraphTraversalAction::Skip
                    }
                } else {
                    // Either a non-hoisted reference or an incompatible parent or child module

                    if entry_modules.insert(module) {
                        // Not assigned a new group before, create a new one.
                        let idx = next_index;
                        next_index += 1;

                        if module_merged_groups.entry(module).or_default().insert(idx) {
                            // Mark and continue traversal because modified (or first visit)
                            GraphTraversalAction::Continue
                        } else {
                            // Unchanged, no need to forward to children
                            GraphTraversalAction::Skip
                        }
                    } else {
                        // Already visited and assigned a new group, no need to forward to
                        // children.
                        GraphTraversalAction::Skip
                    }
                })
            },
            |successor, _| {
                // Visit modules in reverse postorder (lowest rank first, the traversal visits the
                // highest priority first), as we are propagating bitmaps downwards.
                Ok(Reverse(
                    *module_rank
                        .get(&successor)
                        .context("Module rank not found")?,
                ))
            },
        )?;

        drop(inner_span);

        // The traversals below look up and compare the bitmaps of many modules (once per visit),
        // so use a dense id per distinct bitmap instead of the bitmaps themselves.
        let module_bitmap_ids = {
            let _inner_span = tracing::info_span!("intern bitmaps").entered();
            intern_bitmaps(
                module_merged_groups
                    .iter()
                    .map(|(&module, bitmap)| (module, bitmap)),
                module_merged_groups.len(),
            )
            .0
        };
        let bitmap_id = |module: ResolvedVc<Box<dyn Module>>| {
            module_bitmap_ids
                .get(&module)
                .copied()
                .context("every module should have a bitmap")
        };

        let inner_span = tracing::info_span!("chunk group collection").entered();

        span.record("visit_count", visit_count);

        #[derive(Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
        struct ListOccurrence {
            // The field order here is important, these structs will get ordered by the entry
            // index.
            entry: usize,
            list: usize,
            chunk_group: usize,
        }

        // A list of all different execution traces (orderings) of all modules, initially a union of
        // the partition of each chunk's modules (one for each ESM subtree in each chunks), but
        // further split up later on.
        // This is a list (one per chunk group, initially) of lists (one per ESM subtree) of modules
        let mut lists;
        let mut lists_reverse_indices: FxIndexMap<
            ResolvedVc<Box<dyn MergeableModule>>,
            FxIndexSet<ListOccurrence>,
        >;

        // Once we do the reconciliation below, we need to insert new lists, but the lists are per
        // chunk group, so we put them into this one.
        #[allow(non_snake_case)]
        let LISTS_COMMON_IDX: usize;

        // A map of all references between modules with the same bitmap. These are all references,
        // including reexecution edges and cycles. Used to expose additional modules if the
        // bitmap-groups are split up further.
        #[allow(clippy::type_complexity)]
        let mut intra_group_references: FxIndexMap<
            ResolvedVc<Box<dyn Module>>,
            FxIndexSet<ResolvedVc<Box<dyn Module>>>,
        > = FxIndexMap::default();
        // A map of all references between modules with the same bitmap. These are only the
        // references relevant for execution (ignoring cycles), to find the entries of a group.
        #[allow(clippy::type_complexity)]
        let intra_group_references_rev: FxIndexMap<
            ResolvedVc<Box<dyn Module>>,
            FxIndexSet<ResolvedVc<Box<dyn Module>>>,
        >;

        {
            struct ChunkGroupResult {
                first_chunk_group_idx: usize,
                #[allow(clippy::type_complexity)]
                list_lists: Vec<Vec<Vec<ResolvedVc<Box<dyn MergeableModule>>>>>,
                lists_reverse_indices:
                    FxIndexMap<ResolvedVc<Box<dyn MergeableModule>>, FxIndexSet<ListOccurrence>>,
                #[allow(clippy::type_complexity)]
                intra_group_references_rev: FxIndexMap<
                    ResolvedVc<Box<dyn Module>>,
                    FxIndexSet<ResolvedVc<Box<dyn Module>>>,
                >,
            }
            let span = tracing::info_span!("map chunk groups").entered();

            let result = turbo_tasks::parallel::map_collect_chunked_owned::<_, _, Result<Vec<_>>>(
                // TODO without collect
                all_chunk_groups.iter().enumerate().collect(),
                |chunk| {
                    let mut list_lists = vec![];
                    let mut lists_reverse_indices: FxIndexMap<
                        ResolvedVc<Box<dyn MergeableModule>>,
                        FxIndexSet<ListOccurrence>,
                    > = FxIndexMap::default();
                    #[allow(clippy::type_complexity)]
                    let mut intra_group_references_rev: FxIndexMap<
                        ResolvedVc<Box<dyn Module>>,
                        FxIndexSet<ResolvedVc<Box<dyn Module>>>,
                    > = FxIndexMap::default();

                    let mut chunk = chunk.peekable();
                    let first_chunk_group_idx = chunk.peek().unwrap().0;

                    for (chunk_group_idx, chunk_group) in chunk {
                        let mut lists: Vec<Vec<ResolvedVc<Box<dyn MergeableModule>>>> = vec![];

                        // A partition of all modules in the chunk into several execution traces
                        // (orderings), stored in the top-level lists and referenced here by
                        // index.
                        // Keyed by bitmap id.
                        let mut chunk_lists: FxHashMap<u32, usize> =
                            FxHashMap::with_capacity_and_hasher(
                                module_merged_groups.len() / all_chunk_groups.len(),
                                Default::default(),
                            );

                        // The position (in post order, i.e. execution order) and the execution
                        // context of the last module of each list.
                        let mut list_last: Vec<(usize, u32)> = vec![];
                        let mut traversal = ListTraversal::default();

                        let mut visit_preorder =
                            |parent_info: Option<(ResolvedVc<Box<dyn Module>>, &RefData)>,
                             node,
                             traversal: &mut ListTraversal| {
                                if parent_info.is_some_and(|(_, r)| !r.chunking_type.is_parallel())
                                    || traversal.visited.contains(&node)
                                {
                                    return Ok(GraphTraversalAction::Exclude);
                                }
                                if let Some((parent, r)) = parent_info
                                    && matches!(
                                        r.chunking_type,
                                        ChunkingType::Parallel { hoisted: false, .. }
                                    )
                                {
                                    // A module referenced by a non-hoisted reference (e.g.
                                    // `require()` or `import defer`) is not necessarily executed
                                    // at this position, but at some later point. It is traversed
                                    // later, so that modules that are also executed eagerly are
                                    // visited at their eager position.
                                    if bitmap_id(parent)? == bitmap_id(node)? {
                                        traversal
                                            .same_bitmap_non_hoisted_references
                                            .push((node, parent));
                                    }
                                    traversal.non_hoisted_references.push_back(node);
                                    return Ok(GraphTraversalAction::Exclude);
                                }
                                traversal.visited.insert(node);
                                traversal.ancestors.push(ListTraversalAncestor {
                                    bitmap: Some(bitmap_id(node)?),
                                    enter_position: traversal.position,
                                    last_child_position: None,
                                });
                                Ok(GraphTraversalAction::Continue)
                            };
                        let mut visit_postorder =
                            |parent_info: Option<(ResolvedVc<Box<dyn Module>>, &RefData)>,
                             node,
                             traversal: &mut ListTraversal| {
                                let module = node;
                                let bitmap = bitmap_id(module)?;
                                let execution_context = traversal.execution_context;
                                let enter_position = traversal
                                    .ancestors
                                    .pop()
                                    .context("every visited module has an ancestor entry")?
                                    .enter_position;
                                let module_position = traversal.position;
                                traversal.position += 1;

                                if mergeable.contains(&module) {
                                    let mergeable_module =
                                        ResolvedVc::try_downcast::<Box<dyn MergeableModule>>(
                                            module,
                                        )
                                        .context(
                                            "found mergeable module which is not a MergeableModule",
                                        )?;
                                    // A list is executed as a whole. The module can only be
                                    // appended to the list if it is executed in the same
                                    // execution context as the last module of the list, and
                                    // every module executed since then is executed by the module
                                    // itself (its subtree) or imported by a module with the same
                                    // bitmap (which will be part of the list and import it at the
                                    // right position). Otherwise, executing the list would
                                    // execute the module too early.
                                    let can_append = |list_idx: usize| {
                                        let (last_position, last_execution_context) =
                                            list_last[list_idx];
                                        if last_execution_context != execution_context {
                                            return false;
                                        }
                                        // The previously visited children of an ancestor were
                                        // all visited before the next module on the path to the
                                        // current module was entered. So once that module was
                                        // entered right after the last module of the list (or
                                        // before it), the remaining ancestors don't need to be
                                        // checked. This keeps the check cheap for the common case
                                        // of a list growing along a chain of imports.
                                        let mut entered = enter_position;
                                        for ancestor in traversal.ancestors.iter().rev() {
                                            if entered <= last_position + 1 {
                                                return true;
                                            }
                                            if ancestor.bitmap != Some(bitmap)
                                                && ancestor
                                                    .last_child_position
                                                    .is_some_and(|c| c > last_position)
                                            {
                                                return false;
                                            }
                                            entered = ancestor.enter_position;
                                        }
                                        true
                                    };
                                    match chunk_lists.entry(bitmap) {
                                        Entry::Occupied(e) if can_append(*e.get()) => {
                                            let list_idx = *e.get();
                                            let list = &mut lists[list_idx];
                                            list.push(mergeable_module);
                                            list_last[list_idx] =
                                                (module_position, execution_context);
                                            lists_reverse_indices
                                                .entry(mergeable_module)
                                                .or_default()
                                                .insert(ListOccurrence {
                                                    chunk_group: chunk_group_idx,
                                                    list: list_idx,
                                                    entry: list.len() - 1,
                                                });
                                        }
                                        e => {
                                            // New list, insert the module
                                            let idx = lists.len();
                                            match e {
                                                Entry::Occupied(mut e) => {
                                                    e.insert(idx);
                                                }
                                                Entry::Vacant(e) => {
                                                    e.insert(idx);
                                                }
                                            }
                                            lists.push(vec![mergeable_module]);
                                            list_last.push((module_position, execution_context));
                                            lists_reverse_indices
                                                .entry(mergeable_module)
                                                .or_default()
                                                .insert(ListOccurrence {
                                                    chunk_group: chunk_group_idx,
                                                    list: idx,
                                                    entry: 0,
                                                });
                                        }
                                    }
                                }

                                if let Some(parent) = traversal.ancestors.last_mut() {
                                    parent.last_child_position = Some(module_position);
                                }

                                if let Some((parent, _)) = parent_info {
                                    let same_bitmap = bitmap_id(parent)? == bitmap;

                                    if same_bitmap {
                                        intra_group_references_rev
                                            .entry(module)
                                            .or_default()
                                            .insert(parent);
                                    }
                                }
                                Ok(())
                            };

                        traversal.start();
                        module_graph.traverse_edges_dfs(
                            chunk_group.entries(),
                            &mut traversal,
                            &mut visit_preorder,
                            &mut visit_postorder,
                            false,
                            false,
                        )?;
                        while let Some(module) = traversal.non_hoisted_references.pop_front() {
                            if traversal.visited.contains(&module) {
                                continue;
                            }
                            traversal.start();
                            module_graph.traverse_edges_dfs(
                                [module],
                                &mut traversal,
                                &mut visit_preorder,
                                &mut visit_postorder,
                                false,
                                false,
                            )?;
                        }
                        for (module, parent) in traversal.same_bitmap_non_hoisted_references {
                            intra_group_references_rev
                                .entry(module)
                                .or_default()
                                .insert(parent);
                        }

                        list_lists.push(lists);
                    }
                    Ok(ChunkGroupResult {
                        first_chunk_group_idx,
                        list_lists,
                        lists_reverse_indices,
                        intra_group_references_rev,
                    })
                },
            )?;

            drop(span);
            let _span = tracing::info_span!("merging chunk group lists").entered();

            lists = vec![Default::default(); all_chunk_groups.len() + 1];
            LISTS_COMMON_IDX = result.len();
            let mut reverse_index_parts = Vec::with_capacity(result.len());
            let mut intra_group_references_rev_parts = Vec::with_capacity(result.len());
            for ChunkGroupResult {
                first_chunk_group_idx,
                list_lists: result_lists,
                lists_reverse_indices: result_lists_reverse_indices,
                intra_group_references_rev: result_intra_group_references_rev,
            } in result
            {
                lists.splice(
                    first_chunk_group_idx..(first_chunk_group_idx + result_lists.len()),
                    result_lists,
                );
                reverse_index_parts.push(result_lists_reverse_indices);
                intra_group_references_rev_parts.push(result_intra_group_references_rev);
            }
            let shard_count = turbo_tasks::parallel::available_parallelism().map_or(1, |n| n.get());
            lists_reverse_indices = merge_index_maps_of_sets(reverse_index_parts, shard_count);
            intra_group_references_rev =
                merge_index_maps_of_sets(intra_group_references_rev_parts, shard_count);
        }

        drop(inner_span);
        let inner_span = tracing::info_span!("exposed computation").entered();

        // We use list.pop() below, so reverse order using negation
        lists_reverse_indices
            .sort_by_cached_key(|_, b| b.iter().map(|o| o.entry).min().map(|v| -(v as i64)));

        // Modules that are referenced from outside the group, so their exports need to be exposed.
        // Initially these are set based on the bitmaps (and namespace imports), but more modules
        // might need to be exposed if the lists are split up further below.
        let mut exposed_modules_imported: FxHashSet<ResolvedVc<Box<dyn Module>>> =
            FxHashSet::with_capacity_and_hasher(module_merged_groups.len(), Default::default());
        let mut exposed_modules_namespace: FxHashSet<ResolvedVc<Box<dyn Module>>> =
            FxHashSet::with_capacity_and_hasher(module_merged_groups.len(), Default::default());

        module_graph.traverse_edges_dfs(
            entries,
            &mut (),
            |_, _, _| Ok(GraphTraversalAction::Continue),
            |parent_info, node, _| {
                let module = node;

                if let Some((parent, _)) = parent_info {
                    let same_bitmap = bitmap_id(parent)? == bitmap_id(module)?;

                    if same_bitmap {
                        intra_group_references
                            .entry(parent)
                            .or_default()
                            .insert(module);
                    }
                }

                if match parent_info {
                    None => true,
                    Some((parent, _)) => bitmap_id(parent)? != bitmap_id(module)?,
                } {
                    // This module needs to be exposed:
                    // - referenced from another group or
                    // - an entry module (TODO assume it will be required for Node/Edge, but not
                    // necessarily needed for browser),
                    exposed_modules_imported.insert(module);
                }
                if parent_info.is_some_and(|(_, r)| {
                    matches!(
                        r.binding_usage.export,
                        ExportUsage::All
                            | ExportUsage::PartialNamespaceObject(_)
                            | ExportUsage::Passthrough { .. }
                    )
                }) {
                    // This module needs to be exposed:
                    // - namespace import from another group
                    exposed_modules_namespace.insert(module);
                }
                Ok(())
            },
            false,
            false,
        )?;

        drop(inner_span);
        let inner_span = tracing::info_span!("reconciliation").entered();
        while let Some((_, common_occurrences)) = lists_reverse_indices.pop() {
            if common_occurrences.len() < 2 {
                // Module exists only in one list, no need to split
                continue;
            }
            // The module occurs in multiple lists, which need to split up so that there is exactly
            // one list containing the module.

            let first_occurrence = &common_occurrences[0];

            // Find the longest common sequence in the lists, starting from the given module.
            let mut common_length = 2;
            loop {
                let m = lists[first_occurrence.chunk_group][first_occurrence.list]
                    .get(first_occurrence.entry + common_length - 1);
                if m.is_some()
                    && common_occurrences.iter().skip(1).all(
                        |ListOccurrence {
                             chunk_group,
                             list,
                             entry,
                         }| {
                            lists[*chunk_group][*list].get(*entry + common_length - 1) == m
                        },
                    )
                {
                    common_length += 1;
                    continue;
                }

                // Went one too far, the common length is what the previous iteration verified
                common_length -= 1;
                break;
            }

            // Split into three lists:
            // - "common" [occurrence.entry .. occurrence.entry + common_length) -- same for all
            // - "before" [0 .. occurrence.entry)
            // - "after"  [occurrence.entry + common_length .. ]
            let common_list = lists[first_occurrence.chunk_group][first_occurrence.list]
                [first_occurrence.entry..first_occurrence.entry + common_length]
                .to_vec();

            let common_list_index = lists[LISTS_COMMON_IDX].len();
            lists[LISTS_COMMON_IDX].push(common_list.clone());

            // Insert occurrences for the "common" list, skip the first because that is now
            // guaranteed to exist only once
            for (i, &m) in common_list.iter().enumerate().skip(1) {
                let occurrences = lists_reverse_indices
                    .get_mut(&m)
                    .context("every module should have occurrences")?;
                // All occurrences of `m` are the ones in the common sequence, so they are all
                // replaced by the single new one. This holds because modules in one list share a
                // merge bitmap, so they are contained in the same chunk groups, and a module that
                // follows the popped module in every one of its lists has no other occurrences.
                debug_assert_eq!(occurrences.len(), common_occurrences.len());
                debug_assert!(common_occurrences.iter().all(|common_occurrence| {
                    occurrences.contains(&ListOccurrence {
                        chunk_group: common_occurrence.chunk_group,
                        list: common_occurrence.list,
                        entry: common_occurrence.entry + i,
                    })
                }));
                occurrences.clear();
                occurrences.insert(ListOccurrence {
                    chunk_group: LISTS_COMMON_IDX,
                    list: common_list_index,
                    entry: i,
                });
            }

            for common_occurrence in &common_occurrences {
                let list = &mut lists[common_occurrence.chunk_group][common_occurrence.list];
                let after_list = list.split_off(common_occurrence.entry + common_length);
                list.truncate(common_occurrence.entry);
                let before_list = &*list;

                // For all previously merged references (intra_group_references) that now cross
                // "before", "common" and "after", mark the referenced modules as
                // exposed.
                // Note that due to circular dependencies, there can be
                // references that go against execution order (e.g. from "before" to
                // "common").
                // Without a "before" and an "after" list, no reference can cross between them, so
                // there is nothing to expose.
                if !(before_list.is_empty() && after_list.is_empty()) {
                    let before_list =
                        FxHashSet::from_iter(before_list.iter().map(|m| ResolvedVc::upcast(*m)));
                    let common_list =
                        FxHashSet::from_iter(common_list.iter().map(|m| ResolvedVc::upcast(*m)));
                    let after_list =
                        FxHashSet::from_iter(after_list.iter().map(|m| ResolvedVc::upcast(*m)));

                    let references_from_before = before_list
                        .iter()
                        .filter_map(|m| intra_group_references.get(m))
                        .flatten()
                        .copied()
                        .filter(|m| common_list.contains(m) || after_list.contains(m))
                        .collect::<FxHashSet<_>>();
                    let references_from_common = common_list
                        .iter()
                        .filter_map(|m| intra_group_references.get(m))
                        .flatten()
                        .filter(|m| before_list.contains(m) || after_list.contains(m))
                        .collect::<FxHashSet<_>>();
                    let references_from_after = after_list
                        .iter()
                        .filter_map(|m| intra_group_references.get(m))
                        .flatten()
                        .copied()
                        .filter(|m| before_list.contains(m) || common_list.contains(m))
                        .collect::<FxHashSet<_>>();

                    let modules_to_expose = before_list
                        .iter()
                        .chain(common_list.iter())
                        .chain(after_list.iter())
                        .copied()
                        .filter(|m| {
                            references_from_before.contains(m)
                                || references_from_common.contains(m)
                                || references_from_after.contains(m)
                        });

                    exposed_modules_imported.extend(modules_to_expose);
                }

                // The occurrences for the "before" list (`list`) are still valid, need to update
                // the occurrences for the "after" list
                if !after_list.is_empty() {
                    let after_index = lists[LISTS_COMMON_IDX].len();
                    lists[LISTS_COMMON_IDX].push(after_list.clone());
                    for (i, &m) in after_list.iter().enumerate() {
                        let Some(occurrences) = lists_reverse_indices.get_mut(&m) else {
                            bail!("Couldn't find module in reverse list");
                        };

                        let removed = occurrences.swap_remove(&ListOccurrence {
                            chunk_group: common_occurrence.chunk_group,
                            list: common_occurrence.list,
                            entry: common_occurrence.entry + common_length + i,
                        });
                        debug_assert!(removed);

                        occurrences.insert(ListOccurrence {
                            chunk_group: LISTS_COMMON_IDX,
                            list: after_index,
                            entry: i,
                        });
                    }
                }
            }
        }

        // Dedupe the lists
        let lists = lists.into_iter().flatten().collect::<FxHashSet<_>>();

        // Modules with the same bitmap can end up in different lists when a list was split up
        // while collecting the execution traces (to keep the execution order). A reference between
        // such lists crosses a merge group boundary, so the referenced module needs to be exposed.
        {
            let list_of_module = lists
                .iter()
                .enumerate()
                .flat_map(|(i, list)| list.iter().map(move |&m| (ResolvedVc::upcast(m), i)))
                .collect::<FxHashMap<ResolvedVc<Box<dyn Module>>, usize>>();
            for (parent, children) in &intra_group_references {
                let parent_list = list_of_module.get(parent);
                for child in children {
                    if let Some(child_list) = list_of_module.get(child)
                        && parent_list != Some(child_list)
                    {
                        exposed_modules_imported.insert(*child);
                    }
                }
            }
        }

        drop(inner_span);
        let inner_span = tracing::info_span!("merging");
        // Call MergeableModule impl to merge the modules.
        let result = lists
            .into_iter()
            .map(async |list| {
                if list.len() < 2 {
                    // Nothing to merge
                    return Ok(None);
                }

                let list_set = list
                    .iter()
                    .map(|&m| ResolvedVc::upcast::<Box<dyn Module>>(m))
                    .collect::<FxIndexSet<_>>();

                let entry_points = list
                    .iter()
                    .filter(|m| {
                        intra_group_references_rev
                            .get(&ResolvedVc::upcast(**m))
                            .is_none_or(|refs| refs.is_disjoint(&list_set))
                    })
                    .copied()
                    .collect::<Box<[_]>>();
                debug_assert_ne!(entry_points.len(), 0);

                let list_exposed = list
                    .iter()
                    .map(|&m| {
                        (
                            m,
                            if exposed_modules_imported.contains(&ResolvedVc::upcast(m)) {
                                MergeableModuleExposure::External
                            } else if exposed_modules_namespace.contains(&ResolvedVc::upcast(m)) {
                                MergeableModuleExposure::Internal
                            } else {
                                MergeableModuleExposure::None
                            },
                        )
                    })
                    .collect::<Box<[_]>>();

                let entry = *list.last().unwrap();
                let result = entry
                    .merge(
                        MergeableModulesExposed::interned(list_exposed),
                        MergeableModules::interned(entry_points),
                    )
                    .to_resolved()
                    .await?;

                let list_len = list.len();
                Ok(Some((
                    ResolvedVc::upcast::<Box<dyn Module>>(entry),
                    result,
                    list.into_iter()
                        .take(list_len - 1)
                        .map(ResolvedVc::upcast::<Box<dyn Module>>)
                        .collect::<Vec<_>>(),
                )))
            })
            .try_join()
            .instrument(inner_span)
            .await?;

        #[allow(clippy::type_complexity)]
        let mut replacements: FxHashMap<
            ResolvedVc<Box<dyn Module>>,
            Option<ResolvedVc<Box<dyn ChunkableModule>>>,
        > = Default::default();
        #[allow(clippy::type_complexity)]
        let mut replacements_to_original: FxHashMap<
            ResolvedVc<Box<dyn Module>>,
            ResolvedVc<Box<dyn Module>>,
        > = Default::default();
        let mut merged_groups = 0;
        let mut included_modules = 0;

        for (original, replacement, replacement_included) in result.into_iter().flatten() {
            replacements.insert(original, Some(replacement));
            replacements_to_original.insert(ResolvedVc::upcast(replacement), original);
            merged_groups += 1;
            included_modules += replacement_included.len();
            for included in replacement_included {
                replacements.insert(included, None);
            }
        }

        span.record("merged_groups", merged_groups);
        span.record("included_modules", included_modules);

        Ok(MergedModuleInfo {
            replacements: ResolvedVc::cell(replacements),
            replacements_to_original: ResolvedVc::cell(replacements_to_original),
        }
        .cell())
    }
    .instrument(span_outer)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bitmap(bits: &[u32]) -> Bitset {
        bits.iter().copied().collect()
    }

    #[test]
    fn intern_bitmaps_gives_equal_bitmaps_equal_ids() {
        let a = bitmap(&[1, 5, 100_000]);
        let a_reordered = bitmap(&[100_000, 1, 5]);
        let b = bitmap(&[1, 5]);
        let empty = bitmap(&[]);
        let empty2 = bitmap(&[]);
        let entries = [
            ("a", &a),
            ("b", &b),
            ("a_reordered", &a_reordered),
            ("empty", &empty),
            ("empty2", &empty2),
        ];

        let (ids, distinct) = intern_bitmaps(entries.iter().copied(), entries.len());

        assert_eq!(distinct, 3);
        assert_eq!(ids.len(), entries.len());
        assert_eq!(ids["a"], ids["a_reordered"]);
        assert_eq!(ids["empty"], ids["empty2"]);
        assert_ne!(ids["a"], ids["b"]);
        assert_ne!(ids["a"], ids["empty"]);
        assert_ne!(ids["b"], ids["empty"]);
        // Ids are dense and start at zero.
        let mut all = ids.values().copied().collect::<Vec<_>>();
        all.sort_unstable();
        all.dedup();
        assert_eq!(all, vec![0, 1, 2]);
    }

    /// The serial merge that `merge_index_maps_of_sets` replaces.
    fn serial_merge(
        parts: Vec<FxIndexMap<u32, FxIndexSet<u32>>>,
    ) -> FxIndexMap<u32, FxIndexSet<u32>> {
        let mut result: FxIndexMap<u32, FxIndexSet<u32>> = FxIndexMap::default();
        for part in parts {
            for (key, set) in part {
                result.entry(key).or_default().extend(set);
            }
        }
        result
    }

    /// Deterministic pseudo-random parts with overlapping keys, values repeated across parts and
    /// some empty parts.
    fn generate_parts(seed: u64, part_count: usize) -> Vec<FxIndexMap<u32, FxIndexSet<u32>>> {
        let mut state = seed;
        let mut next = move |bound: u32| {
            // xorshift64
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % bound as u64) as u32
        };
        (0..part_count)
            .map(|_| {
                let mut part: FxIndexMap<u32, FxIndexSet<u32>> = FxIndexMap::default();
                if next(4) == 0 {
                    return part;
                }
                for _ in 0..next(40) {
                    let set = part.entry(next(50)).or_default();
                    for _ in 0..next(6) {
                        set.insert(next(20));
                    }
                }
                part
            })
            .collect()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn merge_index_maps_of_sets_matches_serial_merge() {
        for seed in 1..=20 {
            for shard_count in [0, 1, 3, 64] {
                let parts = generate_parts(seed, 1 + seed as usize % 9);
                let expected = serial_merge(parts.clone());
                let actual = merge_index_maps_of_sets(parts, shard_count);
                // Compare as vectors, so the key order and each set's order are checked too.
                assert_eq!(
                    actual
                        .iter()
                        .map(|(k, v)| (*k, v.iter().copied().collect::<Vec<_>>()))
                        .collect::<Vec<_>>(),
                    expected
                        .iter()
                        .map(|(k, v)| (*k, v.iter().copied().collect::<Vec<_>>()))
                        .collect::<Vec<_>>(),
                    "seed {seed}, shard count {shard_count}"
                );
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn merge_index_maps_of_sets_handles_empty_input() {
        for shard_count in [0, 1, 4] {
            let parts: Vec<FxIndexMap<u32, FxIndexSet<u32>>> = vec![Default::default(); 3];
            assert!(merge_index_maps_of_sets(parts, shard_count).is_empty());
            assert!(
                merge_index_maps_of_sets(
                    Vec::<FxIndexMap<u32, FxIndexSet<u32>>>::new(),
                    shard_count
                )
                .is_empty()
            );
        }
    }

    /// With one shard the merge is serial, so it needs no runtime for parallelism.
    #[test]
    fn merge_index_maps_of_sets_single_shard_is_serial() {
        for seed in 1..=20 {
            for shard_count in [0, 1] {
                let parts = generate_parts(seed, 1 + seed as usize % 9);
                let expected = serial_merge(parts.clone());
                let actual = merge_index_maps_of_sets(parts, shard_count);
                assert_eq!(
                    actual
                        .iter()
                        .map(|(k, v)| (*k, v.iter().copied().collect::<Vec<_>>()))
                        .collect::<Vec<_>>(),
                    expected
                        .iter()
                        .map(|(k, v)| (*k, v.iter().copied().collect::<Vec<_>>()))
                        .collect::<Vec<_>>(),
                    "seed {seed}, shard count {shard_count}"
                );
            }
        }
        for shard_count in [0, 1] {
            assert!(
                merge_index_maps_of_sets(
                    Vec::<FxIndexMap<u32, FxIndexSet<u32>>>::new(),
                    shard_count
                )
                .is_empty()
            );
        }
    }
}
