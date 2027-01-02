//! The chunk groups in which a module is always already available.
//!
//! [`ChunkGroupInfo::module_chunk_groups`](super::chunk_group_info::ChunkGroupInfo) contains every
//! chunk group a module is *reachable* in. A chunk group doesn't emit the modules that are
//! available where it is chunked though, e.g. a dynamic `import()` doesn't emit what its parent
//! already loaded, and an entry doesn't emit what another entry that is always loaded before it
//! provides. When that is the case everywhere the chunk group is chunked, the membership never
//! materializes, and decisions about which modules to put into one chunk should ignore it.
//!
//! This only describes what is *proven* to be available. A missing module or chunk group means that
//! the chunk group might emit the module. Availability itself has to be tested with the full
//! `module_chunk_groups`, because that is where the providing chunk group is found.

use anyhow::{Context, Result};
use rustc_hash::{FxHashMap, FxHashSet};
use turbo_bitset::Bitset;
use turbo_tasks::{FxIndexMap, FxIndexSet, ReadRef, ResolvedVc};

use crate::{
    module::Module,
    module_graph::{
        chunk_group_info::{
            ChunkGroup, ChunkGroupEntry, ChunkGroupId, ChunkGroupKey, SharedReference,
        },
        collect::CollectedModules,
    },
};

/// Where the async chunk groups are chunked from. Indexed by chunk group index.
#[turbo_tasks::value(shared)]
#[derive(Debug)]
pub struct AsyncChunkGroupParents {
    /// For each async chunk group, the chunk groups that can emit its async loader, in ascending
    /// order. It is chunked with the availability of one of these. Empty for other chunk groups,
    /// and when the parents are unknown.
    pub parents: Vec<Vec<usize>>,
    /// The async chunk groups that are also entries of the graph. The caller can chunk them
    /// without anything being available.
    pub explicit_roots: Bitset,
}

/// Computes the [`AsyncChunkGroupParents`] from the references that were recorded while computing
/// the chunk groups.
///
/// The chunk groups that contain the importing module (`async_loader_chunk_groups`) are not enough:
/// chunking follows shared and collected references inline, so a module can be chunked (and emit an
/// async loader) as part of a chunk group that is not one of its chunk groups. So this also adds
/// every chunk group whose chunking continues into one of them. Collected references count for all
/// entries, not only for the ones they are active for. That can only add parents, and adding
/// parents only makes the result more conservative.
pub(super) fn compute_async_chunk_group_parents(
    entries: &[&ChunkGroupEntry],
    chunk_groups_map: &FxIndexMap<ChunkGroupKey, FxIndexSet<ResolvedVc<Box<dyn Module>>>>,
    module_chunk_groups: &FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset>,
    async_loader_chunk_groups: &FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset>,
    shared_references: &FxHashSet<SharedReference>,
    collected_modules: &ReadRef<CollectedModules>,
) -> Result<AsyncChunkGroupParents> {
    let _span = tracing::info_span!("compute async chunk group parents").entered();

    let explicit_roots = entries
        .iter()
        .filter_map(|entry| match entry {
            ChunkGroupEntry::Async(module) => chunk_groups_map
                .get_index_of(&ChunkGroupKey::Async(*module))
                .map(|index| index as u32),
            _ => None,
        })
        .collect::<Bitset>();

    // For each chunk group, the chunk groups whose chunking continues into it.
    let mut continued_from: Vec<Bitset> = vec![Bitset::new(); chunk_groups_map.len()];
    for (parent, child, merge_tag) in shared_references {
        let groups = module_chunk_groups
            .get(parent)
            .context("Module chunk group not found")?;
        match merge_tag {
            None => {
                let target = chunk_groups_map
                    .get_index_of(&ChunkGroupKey::Shared(*child))
                    .context("Shared chunk group not found")?;
                continued_from[target] |= groups;
            }
            Some(merge_tag) => {
                for group in groups.iter() {
                    let target = chunk_groups_map
                        .get_index_of(&ChunkGroupKey::SharedMerged {
                            parent: ChunkGroupId::from(group as usize),
                            merge_tag: merge_tag.clone(),
                        })
                        .context("Shared merged chunk group not found")?;
                    continued_from[target].insert(group);
                }
            }
        }
    }
    for (collecting_module, per_entry) in collected_modules.iter() {
        let Some(groups) = module_chunk_groups.get(collecting_module) else {
            continue;
        };
        for (_, references) in per_entry {
            for (_, collected_module) in references {
                let Some(target) =
                    chunk_groups_map.get_index_of(&ChunkGroupKey::Collected(*collected_module))
                else {
                    // Not expected. What chunking continues into is unknown, so any async chunk
                    // group could have a parent that isn't found here.
                    return Ok(AsyncChunkGroupParents {
                        parents: vec![Vec::new(); chunk_groups_map.len()],
                        explicit_roots,
                    });
                };
                continued_from[target] |= groups;
            }
        }
    }

    let parents = chunk_groups_map
        .keys()
        .map(|key| {
            let ChunkGroupKey::Async(module) = key else {
                return Vec::new();
            };
            let Some(loader_groups) = async_loader_chunk_groups.get(module) else {
                return Vec::new();
            };
            let mut parents: Bitset = Bitset::new();
            let mut stack = loader_groups.iter().collect::<Vec<_>>();
            while let Some(group) = stack.pop() {
                if parents.insert(group) {
                    stack.extend(continued_from[group as usize].iter());
                }
            }
            parents.iter().map(|parent| parent as usize).collect()
        })
        .collect();
    Ok(AsyncChunkGroupParents {
        parents,
        explicit_roots,
    })
}

/// For each module, the chunk groups in which it is always already available. Modules that aren't
/// always available in any chunk group are left out.
///
/// A module is available in a chunk group when it is available in *every* context the chunk group
/// is chunked in (see [`chunking_contexts`]), using the same test as chunking: its chunk groups
/// intersect the available chunk groups.
pub(super) fn compute_always_available_chunk_groups(
    chunk_groups: &[ChunkGroup],
    async_parents: &AsyncChunkGroupParents,
    module_chunk_groups: &FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset>,
    nested_async_availability: bool,
) -> FxHashMap<ResolvedVc<Box<dyn Module>>, Bitset> {
    let _span = tracing::info_span!(
        "compute always available chunk groups",
        nested_async_availability
    )
    .entered();

    // These are different cells, which can be from different executions while they recompute.
    if async_parents.parents.len() != chunk_groups.len() {
        return FxHashMap::default();
    }
    let is_async = chunk_groups
        .iter()
        .map(|group| matches!(group, ChunkGroup::Async(_)))
        .collect::<Vec<_>>();
    let may_be_in_async_module = chunk_groups
        .iter()
        .map(|group| matches!(group, ChunkGroup::Async(_) | ChunkGroup::Worker(_)))
        .collect::<Vec<_>>();
    let is_explicit_root = (0..chunk_groups.len())
        .map(|index| async_parents.explicit_roots.contains(index as u32))
        .collect::<Vec<_>>();
    // A parent that is out of range isn't expected. Nothing is known about that group then.
    let entry_parents = chunk_groups
        .iter()
        .map(|group| match group {
            ChunkGroup::NestedEntry { parent, .. } if *parent < chunk_groups.len() => Some(*parent),
            _ => None,
        })
        .collect::<Vec<_>>();
    let Some(contexts) = chunking_contexts(
        &is_async,
        &may_be_in_async_module,
        &is_explicit_root,
        &async_parents.parents,
        &entry_parents,
        nested_async_availability,
    ) else {
        return FxHashMap::default();
    };

    // Many modules have equal chunk groups, so compute the result once for each distinct set.
    let mut always_available_by_chunk_groups: FxHashMap<&Bitset, Bitset> = FxHashMap::default();
    module_chunk_groups
        .iter()
        .filter_map(|(&module, chunk_groups)| {
            let always_available = always_available_by_chunk_groups
                .entry(chunk_groups)
                .or_insert_with(|| always_available_in(chunk_groups, &contexts));
            (!always_available.is_zero()).then(|| (module, always_available.clone()))
        })
        .collect()
}

/// The subset of `chunk_groups` (the chunk groups of a module) in which every context makes the
/// module available.
fn always_available_in(chunk_groups: &Bitset, contexts: &[Option<Vec<Bitset>>]) -> Bitset {
    chunk_groups
        .iter()
        .filter(|&group| {
            let Some(Some(contexts)) = contexts.get(group as usize) else {
                return false;
            };
            !contexts.is_empty()
                && contexts
                    .iter()
                    .all(|available| !chunk_groups.is_disjoint(available))
        })
        .collect()
}

/// For each chunk group (by index), the available chunk groups of each context the group is chunked
/// in, or `None` when nothing is known to be available in that group.
///
/// - A nested entry has exactly one context, in which only its parent (`entry_parents`) is
///   available. What is available to the parent itself is not, because the caller doesn't pass it
///   on. See [`ChunkGroup::NestedEntry`].
/// - Other than that, only async chunk groups that have parents and aren't explicit roots get
///   contexts.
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
/// bug; nothing is known to be available then.
fn chunking_contexts(
    is_async: &[bool],
    may_be_in_async_module: &[bool],
    is_explicit_root: &[bool],
    parents: &[Vec<usize>],
    entry_parents: &[Option<usize>],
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

    let mut available = entry_parents
        .iter()
        .map(|parent| parent.iter().map(|&parent| parent as u32).collect())
        .collect::<Vec<Bitset>>();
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
                if entry_parents[index].is_some() {
                    return Some(vec![available[index].clone()]);
                }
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

#[cfg(test)]
mod tests {
    use turbo_bitset::Bitset;

    use super::{always_available_in, chunking_contexts};

    fn set(bits: &[u32]) -> Bitset {
        bits.iter().copied().collect()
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

    /// [`chunking_contexts`] without nested entries.
    fn async_contexts(
        is_async: &[bool],
        may_be_in_async_module: &[bool],
        is_explicit_root: &[bool],
        parents: &[Vec<usize>],
        nested_async_availability: bool,
    ) -> Option<Vec<Option<Vec<Bitset>>>> {
        chunking_contexts(
            is_async,
            may_be_in_async_module,
            is_explicit_root,
            parents,
            &vec![None; is_async.len()],
            nested_async_availability,
        )
    }

    #[test]
    fn entry_parents_are_not_transitive_but_reach_async_children() {
        // 0: entry, 1: nested in 0, 2: nested in 1, 3: async child of 2
        for nested_async_availability in [true, false] {
            let contexts = chunking_contexts(
                &[false, false, false, true],
                &[false, false, false, true],
                &[false; 4],
                &[vec![], vec![], vec![], vec![2]],
                &[None, Some(0), Some(1), None],
                nested_async_availability,
            )
            .unwrap();
            assert_eq!(
                contexts_as_bits(&contexts),
                vec![
                    None,
                    Some(vec![vec![0]]),
                    Some(vec![vec![1]]),
                    Some(vec![vec![1, 2]])
                ]
            );
        }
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
    fn available_only_when_every_context_provides_the_module() {
        // Only group 1 has contexts: {0} and {2}.
        let contexts = vec![None, Some(vec![set(&[0]), set(&[2])]), None];
        let always_available = |groups: &[u32]| bits(&always_available_in(&set(groups), &contexts));
        // Only available in the context through 0.
        assert_eq!(always_available(&[0, 1]), Vec::<u32>::new());
        assert_eq!(always_available(&[0, 1, 2]), vec![1]);
        // Not available in any context.
        assert_eq!(always_available(&[1]), Vec::<u32>::new());
        // Not in group 1 at all.
        assert_eq!(always_available(&[0, 2]), Vec::<u32>::new());
        // An unknown chunk group doesn't prove anything.
        assert_eq!(always_available(&[0, 7]), Vec::<u32>::new());
    }

    #[test]
    fn contexts_without_availability_prove_nothing() {
        let contexts = vec![None, Some(vec![Bitset::new()]), Some(vec![])];
        assert!(always_available_in(&set(&[0, 1, 2]), &contexts).is_zero());
    }
}
