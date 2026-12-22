//! Algorithm-neutral output types for the style-chunking pipeline, and the availability-aware
//! filtering of the per-chunk-group style lists both algorithms consume.
//!
//! [`StyleGroups`] is the cell type both algorithms — the default ("loose") one in
//! [`super::style_groups_loose`] and the graph-based one in [`super::style_groups_graph`] —
//! produce. Living here means neither algorithm has to import from the other.

use std::hash::Hash;

use anyhow::{Result, bail};
use bincode::{Decode, Encode};
use rustc_hash::{FxHashMap, FxHashSet};
use turbo_bitset::Bitset;
use turbo_tasks::{OperationValue, ResolvedVc, Vc};

use crate::{
    chunk::{
        ChunkItemBatchWithAsyncModuleInfo, ChunkItemWithAsyncModuleInfo, ChunkableModule,
        ChunkingContext,
    },
    module::Module,
    module_graph::{ModuleGraph, chunk_group_info::ChunkGroup},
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
/// chunked in, e.g. a dynamic `import()` doesn't emit the CSS its parent already loaded, and an
/// entry doesn't emit the CSS of another entry that is always loaded before it. Without
/// this filtering, the algorithms would see memberships that never materialize, which splits the
/// parent's CSS into more chunks than necessary, and can make a child's import order constrain
/// CSS the parent loads before the child.
///
/// A module is only removed when it is proven to be available everywhere the group is chunked, see
/// [`crate::module_graph::chunk_group_info::ChunkGroupInfo::always_available_chunk_groups`].
/// Keeping a module that is available is always correct, just less compact, so in these cases
/// modules are kept:
///
/// - When the chunking context doesn't split async imports, async chunk groups are chunked inline
///   and nothing is removed from any chunk group.
/// - When the chunk groups of any style module in a list are missing or inconsistent, that whole
///   list is kept.
/// - A module that would be removed from every chunk group listing it is kept everywhere, so that
///   every style module of the lists still gets a place in the style groups.
pub(super) async fn remove_styles_available_from_parents(
    module_graph: Vc<ModuleGraph>,
    chunking_context: Vc<Box<dyn ChunkingContext>>,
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
    // Only async chunk groups and nested entries can have modules removed, so don't compute
    // anything when none of them has any style module.
    let has_removable_styles = chunk_groups
        .iter()
        .zip(styles.iter())
        .any(|(group, styles)| {
            matches!(group, ChunkGroup::Async(_) | ChunkGroup::NestedEntry { .. })
                && !styles.is_empty()
        });
    if !has_removable_styles || !chunking_context.chunk_loading().await?.can_split_async() {
        return Ok(());
    }
    let nested_async_availability = *chunking_context
        .is_nested_async_availability_enabled()
        .await?;

    let chunk_group_info = module_graph.chunk_group_info();
    let module_chunk_groups = chunk_group_info
        .module_chunk_groups()
        .keyed_reader()
        .await?;
    let always_available = chunk_group_info
        .always_available_chunk_groups(nested_async_availability)
        .keyed_reader()
        .await?;
    remove_available(
        styles,
        |module| module_chunk_groups.get(&ResolvedVc::upcast::<Box<dyn Module>>(module)),
        |module| always_available.get(&ResolvedVc::upcast::<Box<dyn Module>>(module)),
    );
    Ok(())
}

/// Removes from each list the modules that are always available in that list's chunk group
/// (`always_available_of` contains it). A module that would be removed from every list containing
/// it is kept.
///
/// A list is kept unchanged when the chunk groups (`chunk_groups_of`) of any of its modules are
/// unknown, contain an index that is out of range, or don't contain the list's own chunk group.
/// Then the chunk groups don't belong to these lists, so nothing derived from them can prove
/// availability.
fn remove_available<'a, M: Copy + Eq + Hash>(
    styles: &mut [Vec<M>],
    chunk_groups_of: impl Fn(M) -> Option<&'a Bitset>,
    always_available_of: impl Fn(M) -> Option<&'a Bitset>,
) {
    let count = styles.len();
    let is_always_available = |index: usize, module: M| {
        always_available_of(module).is_some_and(|chunk_groups| chunk_groups.contains(index as u32))
    };
    let can_remove = styles
        .iter()
        .enumerate()
        .map(|(index, list)| {
            // Most lists have nothing to remove, so they don't need to be checked.
            list.iter()
                .any(|&module| is_always_available(index, module))
                && list.iter().all(|&module| {
                    chunk_groups_of(module).is_some_and(|chunk_groups| {
                        chunk_groups.contains(index as u32)
                            && chunk_groups.iter().all(|group| (group as usize) < count)
                    })
                })
        })
        .collect::<Vec<_>>();
    let is_available =
        |index: usize, module: M| can_remove[index] && is_always_available(index, module);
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

    use super::remove_available;

    fn set(bits: &[u32]) -> Bitset {
        let mut set = Bitset::new();
        for &bit in bits {
            set.insert(bit);
        }
        set
    }

    #[test]
    fn removes_only_always_available_modules() {
        // Group 0 lists [a, b]. Group 1 lists [a, b, c]. Group 2 lists [b].
        let chunk_groups = [
            set(&[0, 1]),    // a
            set(&[0, 1, 2]), // b
            set(&[1]),       // c
        ];
        // Only `b` is always available, and only in group 1.
        let always_available = [None, Some(set(&[1])), None];
        let mut styles = vec![vec![0usize, 1], vec![0, 1, 2], vec![1]];
        remove_available(
            &mut styles,
            |m| chunk_groups.get(m),
            |m| always_available[m].as_ref(),
        );
        assert_eq!(styles, vec![vec![0, 1], vec![0, 2], vec![1]]);
    }

    #[test]
    fn keeps_the_whole_list_when_chunk_groups_are_inconsistent() {
        // Module 0 is always available in group 1 and would be removed from it on its own.
        let always_available = [Some(set(&[1])), None];
        for inconsistent in [
            None,                  // unknown
            Some(set(&[0, 1, 7])), // valid groups and one that is out of range
            Some(set(&[0])),       // not in the chunk group that lists it
        ] {
            let chunk_groups = [Some(set(&[0, 1])), inconsistent];
            let mut styles = vec![vec![0usize, 1], vec![0, 1]];
            remove_available(
                &mut styles,
                |m| chunk_groups[m].as_ref(),
                |m| always_available[m].as_ref(),
            );
            assert_eq!(styles, vec![vec![0, 1], vec![0, 1]]);
        }
    }

    #[test]
    fn keeps_modules_that_would_be_removed_everywhere() {
        // The module claims to be in group 0, but group 0 doesn't list it.
        let chunk_groups = [set(&[0, 1])];
        let always_available = [set(&[1])];
        let mut styles = vec![vec![], vec![0usize]];
        remove_available(
            &mut styles,
            |m| chunk_groups.get(m),
            |m| always_available.get(m),
        );
        assert_eq!(styles, vec![vec![], vec![0]]);
    }
}
