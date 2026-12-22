//! Algorithm-neutral output types for the style-chunking pipeline, and the availability-aware
//! filtering of the per-chunk-group style lists both algorithms consume.
//!
//! [`StyleGroups`] is the cell type both algorithms — the default ("loose") one in
//! [`super::style_groups_loose`] and the graph-based one in [`super::style_groups_graph`] —
//! produce. Living here means neither algorithm has to import from the other.

use std::hash::Hash;

use anyhow::{Context, Result, bail};
use bincode::{Decode, Encode};
use rustc_hash::{FxHashMap, FxHashSet};
use turbo_bitset::Bitset;
use turbo_tasks::{FxIndexSet, OperationValue, ResolvedVc, Vc};

use crate::{
    chunk::{
        ChunkItemBatchWithAsyncModuleInfo, ChunkItemWithAsyncModuleInfo, ChunkableModule,
        ChunkingContext, ChunkingType,
    },
    emit_collect::CollectingModule,
    module::Module,
    module_graph::{
        GraphTraversalAction, ModuleGraph,
        chunk_group_info::{ChunkGroup, ChunkGroupEntry},
        module_batch::ModuleOrBatch,
        module_batches::ModuleBatchesGraph,
    },
};

/// Wrapper around an `f32` that implements [`turbo_tasks::TaskInput`] (and the other derives the
/// [`StyleGroupsAlgorithm`] enum needs) by going through the IEEE-754 bit pattern. Use
/// [`F32TaskInput::get`] / [`F32TaskInput::from`] at the boundary; do not match on the inner
/// `u32` directly.
#[turbo_tasks::task_input]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, OperationValue, Encode, Decode)]
pub struct F32TaskInput(u32);

impl F32TaskInput {
    pub const fn from(value: f32) -> Self {
        Self(value.to_bits())
    }
    pub const fn get(self) -> f32 {
        f32::from_bits(self.0)
    }
}

/// Selects the algorithm used to compute [`StyleGroups`].
#[turbo_tasks::value(shared, operation, task_input)]
#[derive(Clone, Debug, Default, Hash)]
pub enum StyleGroupsAlgorithm {
    /// Default ("loose") algorithm, see
    /// [`crate::module_graph::style_groups_loose::compute_style_groups`].
    #[default]
    Default,
    /// Graph-analysis based algorithm, see
    /// [`crate::module_graph::style_groups_graph::compute_style_groups_graph`].
    Graph {
        /// See `experimental.cssChunking.requestCost` in Next.js.
        request_cost: F32TaskInput,
        /// See `experimental.cssChunking.weightDistribution` in Next.js.
        weight_distribution: F32TaskInput,
    },
}

impl StyleGroupsAlgorithm {
    /// Build a [`StyleGroupsAlgorithm::Graph`] variant from real `f32` cost parameters.
    pub fn graph(request_cost: f32, weight_distribution: f32) -> Self {
        Self::Graph {
            request_cost: F32TaskInput::from(request_cost),
            weight_distribution: F32TaskInput::from(weight_distribution),
        }
    }
}

#[turbo_tasks::task_input]
#[derive(Debug, Clone, PartialEq, Eq, Hash, Encode, Decode)]
pub struct StyleGroupsConfig {
    pub max_chunk_size: usize,
    pub algorithm: StyleGroupsAlgorithm,
}

/// Per-item metadata produced by the style chunking algorithms.
#[turbo_tasks::task_input]
#[derive(Debug, Clone, PartialEq, Eq, Hash, Encode, Decode)]
pub struct StyleItemInfo {
    /// Stable sort key applied by the production-chunking pass when ordering chunks within a chunk
    /// group. The loose algorithm produces all `None` orders and relies on input order; the graph
    /// algorithm produces all `Some(_)` orders (including for singletons). Mixing `Some` and
    /// `None` within a single [`StyleGroups`] result is not produced in practice — the
    /// production-chunking sort treats `None` as a sort key that is less than any `Some(_)`, but
    /// this branch is only exercised in the all-`None` (loose) case.
    pub order: Option<u32>,
    /// `Some(batch)` when this chunk item shares its emitted chunk with other items. `None` for
    /// items that end up alone in their own chunk under the graph algorithm.
    pub batch: Option<ResolvedVc<ChunkItemBatchWithAsyncModuleInfo>>,
}

/// Styling must not be duplicated in the application. The simplest way to achieve this is to put
/// every styling chunk item into a separate chunk. That works, but isn't efficient since it would
/// cause a lot of requests. Instead, multiple chunk items are grouped together and placed in a
/// single shared chunk. `StyleGroups` specifies how chunk items are grouped together.
#[turbo_tasks::value(shared)]
pub struct StyleGroups {
    /// Per-item info keyed by chunk item.
    ///
    /// The loose algorithm only inserts items it actively grouped into shared chunks (everything
    /// else is implicitly emitted as a singleton chunk preserving input order). The graph
    /// algorithm inserts every input item — including singletons — so its result fully determines
    /// the final per-chunk-group ordering through `StyleItemInfo::order`.
    pub shared_chunk_items: FxHashMap<ChunkItemWithAsyncModuleInfo, StyleItemInfo>,
}

/// Constructor for [`StyleGroups`] that's accessible from both algorithm modules without
/// forcing the cell visibility wider.
pub(super) fn make_style_groups(
    shared_chunk_items: FxHashMap<ChunkItemWithAsyncModuleInfo, StyleItemInfo>,
) -> Vc<StyleGroups> {
    StyleGroups { shared_chunk_items }.cell()
}

/// The style modules of each chunk group, in the order the chunk group loads them, indexed by chunk
/// group index (see [`crate::module_graph::chunk_group_info::ChunkGroupInfo::chunk_groups`]).
pub(super) type ChunkGroupStyles = Vec<Vec<ResolvedVc<Box<dyn ChunkableModule>>>>;

/// Removes from each chunk group's style list the style modules that chunking that group never
/// emits, because every context the group is chunked in already makes them available.
///
/// Both style-groups algorithms decide how to batch style modules from the style lists of all chunk
/// groups. A chunk group only emits the modules that aren't available from the context it is
/// chunked in, e.g. a dynamic `import()` doesn't emit the CSS its parent already loaded. Without
/// this filtering, the algorithms would see memberships that never materialize, which splits the
/// parent's CSS into more chunks than necessary, and can make a child's import order constrain
/// CSS the parent loads before the child.
///
/// A module is only removed when availability is proven for *every* context of the group, using
/// the same test as chunking (the module's chunk groups intersect the available chunk groups).
/// When availability can't be proven, a group keeps its full list, which is always correct, just
/// less compact:
///
/// - Only async chunk groups are considered. Their contexts are the chunk groups that can emit
///   their async loader, found by [`async_loader_parents`].
/// - An async chunk group that is also an explicit graph entry can be chunked from the root
///   availability by the caller, so it keeps its full list.
/// - When the chunking context doesn't split async imports, async chunk groups are chunked inline
///   and nothing is removed.
/// - When the chunk groups of any style module in a list are missing or inconsistent, that whole
///   list is kept.
/// - A module that would be removed from every chunk group listing it is kept everywhere, so that
///   every style module of the lists still gets a place in the style groups.
pub(super) async fn remove_styles_available_from_parents(
    module_graph: Vc<ModuleGraph>,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
    batches_graph: &ModuleBatchesGraph,
    chunk_groups: &[ChunkGroup],
    styles: &mut ChunkGroupStyles,
) -> Result<()> {
    if styles.len() != chunk_groups.len() {
        bail!(
            "style lists for {} chunk groups, but there are {} chunk groups",
            styles.len(),
            chunk_groups.len()
        );
    }
    // Only async chunk groups can have modules removed, so skip the extra traversal when none of
    // them has any style module.
    let has_async_styles = chunk_groups
        .iter()
        .zip(styles.iter())
        .any(|(group, styles)| matches!(group, ChunkGroup::Async(_)) && !styles.is_empty());
    if !has_async_styles || !chunking_context.chunk_loading().await?.can_split_async() {
        return Ok(());
    }
    let nested_async_availability = *chunking_context
        .is_nested_async_availability_enabled()
        .await?;

    let async_group_index = chunk_groups
        .iter()
        .enumerate()
        .filter_map(|(index, group)| match group {
            ChunkGroup::Async(module) => Some((*module, index)),
            _ => None,
        })
        .collect::<FxHashMap<_, _>>();
    let mut is_explicit_root = vec![false; chunk_groups.len()];
    for entry in module_graph.await?.all_chunk_group_entries() {
        if let ChunkGroupEntry::Async(module) = entry
            && let Some(&index) = async_group_index.get(module)
        {
            is_explicit_root[index] = true;
        }
    }
    let is_async = chunk_groups
        .iter()
        .map(|group| matches!(group, ChunkGroup::Async(_)))
        .collect::<Vec<_>>();
    let may_be_in_async_module = chunk_groups
        .iter()
        .map(|group| matches!(group, ChunkGroup::Async(_) | ChunkGroup::Worker(_)))
        .collect::<Vec<_>>();

    let parents = async_loader_parents(batches_graph, chunk_groups, &async_group_index).await?;
    let Some(contexts) = async_contexts(
        &is_async,
        &may_be_in_async_module,
        &is_explicit_root,
        &parents,
        nested_async_availability,
    ) else {
        return Ok(());
    };

    let module_chunk_groups = module_graph
        .chunk_group_info()
        .module_chunk_groups()
        .keyed_reader()
        .await?;
    remove_available(styles, &contexts, |module| {
        module_chunk_groups.get(&ResolvedVc::upcast::<Box<dyn Module>>(module))
    });
    drop(module_chunk_groups);
    Ok(())
}

/// For each chunk group (by index), the chunk groups that can emit the async loader of that chunk
/// group (only non-empty for async chunk groups). Chunking an async chunk group happens with the
/// availability of one of these.
///
/// The chunk groups of the loader's importing module ([`super::chunk_group_info::ChunkGroupInfo::
/// async_loader_chunk_groups`]) are not enough: chunking follows shared and collected references
/// inline, so a module can be chunked (and emit a loader) as part of a chunk group that is not one
/// of its chunk groups. So this traverses every chunk group like chunking does, and records the
/// async references it reaches. It follows every page-entry-scoped edge, which can only add
/// parents, and adding parents only makes the result more conservative.
pub(super) async fn async_loader_parents(
    batches_graph: &ModuleBatchesGraph,
    chunk_groups: &[ChunkGroup],
    async_group_index: &FxHashMap<ResolvedVc<Box<dyn Module>>, usize>,
) -> Result<Vec<Vec<usize>>> {
    let page_entry_scopes = batches_graph.all_page_entry_scopes();
    let mut parents = vec![Vec::new(); chunk_groups.len()];
    for (index, chunk_group) in chunk_groups.iter().enumerate() {
        let mut entries = Vec::with_capacity(chunk_group.entries_count());
        for entry in batches_graph.get_ordered_entries(chunk_group, index)? {
            entries.push(batches_graph.get_entry_index(entry).await?);
        }
        let mut visited = FxHashSet::default();
        let mut async_targets = FxIndexSet::default();
        batches_graph.traverse_edges_from_entries_dfs(
            entries,
            Some(&page_entry_scopes),
            &mut (),
            |parent_info, node, _| {
                // The order of these checks matches `chunk_group_content`.
                if let Some((_, edge)) = parent_info
                    && matches!(edge.ty, ChunkingType::Worker { .. })
                {
                    return Ok(GraphTraversalAction::Exclude);
                }
                // A batch without chunkable modules. Chunking continues through it for every other
                // edge type.
                if matches!(node, ModuleOrBatch::None(_)) {
                    return Ok(GraphTraversalAction::Continue);
                }
                if let Some((_, edge)) = parent_info {
                    if edge.ty.is_traced() {
                        return Ok(GraphTraversalAction::Exclude);
                    }
                    // Continue into collecting modules regardless of the edge type.
                    let is_collecting = edge
                        .module
                        .and_then(ResolvedVc::try_downcast::<Box<dyn CollectingModule>>)
                        .is_some();
                    if !is_collecting {
                        match &edge.ty {
                            ChunkingType::Parallel { .. }
                            | ChunkingType::Shared { .. }
                            | ChunkingType::Collected { .. }
                            | ChunkingType::PerEntry => {}
                            ChunkingType::Async => {
                                let module = edge
                                    .module
                                    .context("Module in async chunking edge is missing")?;
                                async_targets.insert(module);
                                return Ok(GraphTraversalAction::Exclude);
                            }
                            ChunkingType::Isolated { .. }
                            | ChunkingType::Worker { .. }
                            | ChunkingType::Traced { .. }
                            | ChunkingType::Emitted { .. } => {
                                return Ok(GraphTraversalAction::Exclude);
                            }
                        }
                    }
                }
                Ok(if visited.insert(*node) {
                    GraphTraversalAction::Continue
                } else {
                    GraphTraversalAction::Exclude
                })
            },
            |_, _, _| {},
        )?;
        for module in async_targets {
            // The graph and the chunk groups are separate cells, so a mismatch can be transient.
            let &target = async_group_index
                .get(&module)
                .context("an async reference has no async chunk group")?;
            parents[target].push(index);
        }
    }
    Ok(parents)
}

/// For each chunk group (by index), the available chunk groups of each context the group is chunked
/// in, or `None` when nothing may be removed from that group.
///
/// - Only async chunk groups that have parents and aren't explicit roots get contexts.
/// - The context through parent `P` makes `available(P) ∪ {P}` available. When nested async
///   availability is disabled and `P` is chunked inside of an async chunk group, chunking passes on
///   `P`'s own incoming availability instead, which doesn't contain `P`. That applies to async
///   chunk groups, and to web workers started from one, because they inherit being inside of it.
///   Where a worker is started from isn't tracked, so every worker is treated like that
///   (`may_be_in_async_module`), which only makes the result more conservative.
/// - `available(i)` is what is available in *every* context of `i` (the intersection of its
///   contexts). It is computed as a least fixed point starting from nothing, so async cycles can
///   only under-approximate it.
///
/// Returns `None` if the fixed point doesn't converge within the expected bound, which would be a
/// bug; the caller then keeps all lists unchanged.
fn async_contexts(
    is_async: &[bool],
    may_be_in_async_module: &[bool],
    is_explicit_root: &[bool],
    parents: &[Vec<usize>],
    nested_async_availability: bool,
) -> Option<Vec<Option<Vec<Bitset>>>> {
    let count = is_async.len();
    let has_contexts =
        |index: usize| is_async[index] && !is_explicit_root[index] && !parents[index].is_empty();
    let available_through = |parent: usize, available: &[Bitset]| {
        let mut groups = available[parent].clone();
        if nested_async_availability || !may_be_in_async_module[parent] {
            groups.insert(parent as u32);
        }
        groups
    };

    let mut available = vec![Bitset::new(); count];
    // Every round that changes something adds at least one chunk group to some `available` set,
    // so the iteration converges within `count * count` rounds.
    let mut converged = false;
    for _ in 0..=count.saturating_mul(count) {
        let mut changed = false;
        for index in 0..count {
            if !has_contexts(index) {
                continue;
            }
            let mut intersection: Option<Bitset> = None;
            for &parent in &parents[index] {
                let groups = available_through(parent, &available);
                intersection = Some(match intersection {
                    None => groups,
                    Some(intersection) => &intersection & &groups,
                });
            }
            let intersection = intersection.unwrap_or_default();
            // The sets only grow, so a changed set has more members. (Comparing the count avoids
            // depending on the block layout of equal sets.)
            if intersection.count_ones() != available[index].count_ones() {
                available[index] = intersection;
                changed = true;
            }
        }
        if !changed {
            converged = true;
            break;
        }
    }
    if !converged {
        return None;
    }

    Some(
        (0..count)
            .map(|index| {
                has_contexts(index).then(|| {
                    parents[index]
                        .iter()
                        .map(|&parent| available_through(parent, &available))
                        .collect()
                })
            })
            .collect(),
    )
}

/// Removes from each list the modules whose chunk groups (`chunk_groups_of`) intersect every
/// context of that list's chunk group. A module that would be removed from every list containing it
/// is kept.
///
/// A list is kept unchanged when the chunk groups of any of its modules are unknown, contain an
/// index that is out of range, or don't contain the list's own chunk group. Then the chunk groups
/// don't belong to these lists, so none of them can prove availability.
fn remove_available<'a, M: Copy + Eq + Hash>(
    styles: &mut [Vec<M>],
    contexts: &[Option<Vec<Bitset>>],
    chunk_groups_of: impl Fn(M) -> Option<&'a Bitset>,
) {
    let count = styles.len();
    let is_consistent = styles
        .iter()
        .enumerate()
        .map(|(index, list)| {
            // Lists without contexts are never changed, so they don't need to be checked.
            contexts.get(index).is_some_and(Option::is_some)
                && list.iter().all(|&module| {
                    chunk_groups_of(module).is_some_and(|chunk_groups| {
                        chunk_groups.contains(index as u32)
                            && chunk_groups.iter().all(|group| (group as usize) < count)
                    })
                })
        })
        .collect::<Vec<_>>();
    let is_available = |index: usize, module: M| {
        if !is_consistent[index] {
            return false;
        }
        let Some(Some(contexts)) = contexts.get(index) else {
            return false;
        };
        !contexts.is_empty()
            && chunk_groups_of(module).is_some_and(|chunk_groups| {
                contexts
                    .iter()
                    .all(|available| !chunk_groups.is_disjoint(available))
            })
    };
    let mut kept = FxHashSet::default();
    let mut any_removed = false;
    for (index, list) in styles.iter().enumerate() {
        for &module in list {
            if is_available(index, module) {
                any_removed = true;
            } else {
                kept.insert(module);
            }
        }
    }
    if !any_removed {
        return;
    }
    for (index, list) in styles.iter_mut().enumerate() {
        // A module that is kept nowhere else stays in every list (`kept` doesn't contain it).
        list.retain(|&module| !kept.contains(&module) || !is_available(index, module));
    }
}

#[cfg(test)]
mod tests {
    use turbo_bitset::Bitset;

    use super::{async_contexts, remove_available};

    fn set(bits: &[u32]) -> Bitset {
        let mut set = Bitset::new();
        for &bit in bits {
            set.insert(bit);
        }
        set
    }

    fn bits(set: &Bitset) -> Vec<u32> {
        set.iter().collect()
    }

    fn contexts_as_bits(contexts: &[Option<Vec<Bitset>>]) -> Vec<Option<Vec<Vec<u32>>>> {
        contexts
            .iter()
            .map(|contexts| contexts.as_ref().map(|c| c.iter().map(bits).collect()))
            .collect()
    }

    #[test]
    fn async_child_is_chunked_with_its_parent_available() {
        // 0: entry, 1: async child of 0
        let contexts = async_contexts(
            &[false, true],
            &[false, true],
            &[false, false],
            &[vec![], vec![0]],
            true,
        );
        assert_eq!(
            contexts_as_bits(&contexts.unwrap()),
            vec![None, Some(vec![vec![0]])]
        );
    }

    #[test]
    fn nested_async_availability_controls_the_immediate_parent() {
        // 0: entry, 1: async child of 0, 2: async child of 1
        let is_async = [false, true, true];
        let parents = [vec![], vec![0], vec![1]];
        let nested = async_contexts(&is_async, &is_async, &[false; 3], &parents, true).unwrap();
        assert_eq!(contexts_as_bits(&nested)[2], Some(vec![vec![0, 1]]));
        // Without nested async availability, chunking passes the parent's incoming availability
        // on, which doesn't contain the parent itself.
        let flat = async_contexts(&is_async, &is_async, &[false; 3], &parents, false).unwrap();
        assert_eq!(contexts_as_bits(&flat)[2], Some(vec![vec![0]]));
    }

    #[test]
    fn workers_may_be_inside_of_an_async_chunk_group() {
        // 0: worker, 1: async child of 0
        let contexts = |nested| {
            let contexts = async_contexts(
                &[false, true],
                &[true, true],
                &[false; 2],
                &[vec![], vec![0]],
                nested,
            );
            contexts_as_bits(&contexts.unwrap())
        };
        assert_eq!(contexts(true), vec![None, Some(vec![vec![0]])]);
        // The worker might have been started from an async chunk group, so it isn't available.
        assert_eq!(contexts(false), vec![None, Some(vec![vec![]])]);
    }

    #[test]
    fn descendants_only_inherit_what_every_parent_provides() {
        // 0, 1: entries, 2: async child of both, 3: async child of 2
        let contexts = async_contexts(
            &[false, false, true, true],
            &[false, false, true, true],
            &[false; 4],
            &[vec![], vec![], vec![0, 1], vec![2]],
            true,
        )
        .unwrap();
        let contexts = contexts_as_bits(&contexts);
        assert_eq!(contexts[2], Some(vec![vec![0], vec![1]]));
        assert_eq!(contexts[3], Some(vec![vec![2]]));
    }

    #[test]
    fn async_cycles_under_approximate() {
        // 0: entry, 1: async child of 0 and of 2, 2: async child of 1
        let contexts = async_contexts(
            &[false, true, true],
            &[false, true, true],
            &[false; 3],
            &[vec![], vec![0, 2], vec![1]],
            true,
        )
        .unwrap();
        let contexts = contexts_as_bits(&contexts);
        assert_eq!(contexts[1], Some(vec![vec![0], vec![1, 2]]));
        assert_eq!(contexts[2], Some(vec![vec![1]]));
    }

    #[test]
    fn explicit_roots_and_unreached_async_groups_keep_everything() {
        // 0: entry, 1: async child of 0 that is also an explicit root, 2: async without parents
        let contexts = async_contexts(
            &[false, true, true],
            &[false, true, true],
            &[false, true, false],
            &[vec![], vec![0], vec![]],
            true,
        )
        .unwrap();
        assert_eq!(contexts_as_bits(&contexts), vec![None, None, None]);
    }

    #[test]
    fn removes_only_modules_available_in_every_context() {
        // Group 0 lists [a, b]. Group 1 (contexts {0} and {2}) lists [a, b, c]. Group 2 lists [b].
        let chunk_groups = [
            set(&[0, 1]),    // a
            set(&[0, 1, 2]), // b
            set(&[1]),       // c
        ];
        let mut styles = vec![vec![0usize, 1], vec![0, 1, 2], vec![1]];
        let contexts = vec![None, Some(vec![set(&[0]), set(&[2])]), None];
        remove_available(&mut styles, &contexts, |m| chunk_groups.get(m));
        // `a` is only available in the context through 0, and `c` in neither. Only `b` is
        // available in both contexts.
        assert_eq!(styles, vec![vec![0, 1], vec![0, 2], vec![1]]);
    }

    #[test]
    fn keeps_the_whole_list_when_chunk_groups_are_inconsistent() {
        // Module 0 is available from group 0 and would be removed from group 1 on its own.
        for inconsistent in [
            None,                  // unknown
            Some(set(&[0, 1, 7])), // valid groups and one that is out of range
            Some(set(&[0])),       // not in the chunk group that lists it
        ] {
            let chunk_groups = [Some(set(&[0, 1])), inconsistent];
            let mut styles = vec![vec![0usize, 1], vec![0, 1]];
            let contexts = vec![None, Some(vec![set(&[0])])];
            remove_available(&mut styles, &contexts, |m| chunk_groups[m].as_ref());
            assert_eq!(styles, vec![vec![0, 1], vec![0, 1]]);
        }
    }

    #[test]
    fn keeps_modules_that_would_be_removed_everywhere() {
        // The module claims to be in group 0, but group 0 doesn't list it.
        let chunk_groups = [set(&[0, 1])];
        let mut styles = vec![vec![], vec![0usize]];
        let contexts = vec![None, Some(vec![set(&[0])])];
        remove_available(&mut styles, &contexts, |m| chunk_groups.get(m));
        assert_eq!(styles, vec![vec![], vec![0]]);
    }
}
