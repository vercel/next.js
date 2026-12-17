use std::{borrow::Cow, collections::BinaryHeap, hash::BuildHasherDefault, mem::take};

use anyhow::{Context, Result, bail};
use rustc_hash::{FxHashMap, FxHasher};
use smallvec::{SmallVec, smallvec};
use tracing::{Instrument, field::Empty};
use turbo_bitset::Bitset;
use turbo_prehash::BuildHasherExt;
use turbo_rcstr::RcStr;
use turbo_tasks::{FxIndexMap, FxIndexSet, MappedReadRef, ReadRef, ResolvedVc, TryJoinIterExt, Vc};

use crate::{
    chunk::{
        ChunkItemBatchGroup, ChunkItemBatchWithAsyncModuleInfo, ChunkItemWithAsyncModuleInfo,
        ChunkingConfig, ChunkingContext,
        chunking::{
            ChunkComponent, ChunkItemOrBatchWithInfo, SplitContext, batch_group_sort_key,
            deterministic_grouping::deterministic_grouping,
            dev::{dev_heuristic_buckets, expand_batches},
            item_sort_key, make_chunk,
        },
    },
    module_graph::{ModuleGraph, chunk_group_info::ModuleToChunkGroups},
};

/// Default estimated cost of an additional request, in bytes (200 KB).
pub const DEFAULT_ESTIMATED_REQUEST_COST_BYTES: u64 = 200_000;

/// Probability that a navigation stays within a cluster.
const CLUSTER_NAVIGATION_PROBABILITY: f64 = 0.6;

/// How [`make_production_chunks`] forms the initial chunk candidates and which candidates it may
/// merge.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CandidateMode {
    /// Production chunking: one candidate per set of chunk groups. Any candidates may be merged
    /// when the cost model sees a benefit.
    Production,
    /// Commons chunking for development: the chunk items of each set of chunk groups are split
    /// into multiple candidates by the development heuristics (see
    /// [`crate::chunk::chunking::dev::dev_heuristic_buckets`]). Candidates of different sets of
    /// chunk groups are only merged (including into the remained chunk) when both are smaller
    /// than `min_chunk_size`, so that bigger shared code is never duplicated by merging. Chunk
    /// items without a module (e.g. async loaders) get a chunk of their own.
    DevCommons,
}

pub async fn make_production_chunks(
    chunk_items: Vec<&ChunkItemOrBatchWithInfo>,
    batch_groups: Vec<ResolvedVc<ChunkItemBatchGroup>>,
    module_graph: Vc<ModuleGraph>,
    chunking_config: &ChunkingConfig,
    mode: CandidateMode,
    mut split_context: SplitContext<'_>,
) -> Result<()> {
    let span_outer = tracing::info_span!(
        "make production chunks",
        chunk_items = chunk_items.len(),
        chunks_before_limits = Empty,
        merge_iterations = Empty,
        chunks = Empty,
        total_size = Empty
    );
    let span = span_outer.clone();
    async move {
        let module_chunk_groups = module_graph.chunk_group_info().module_chunk_groups();
        // Only the heuristics, so this doesn't depend on the whole `ChunkGroupInfo` (which
        // changes with every change of the set of chunk groups).
        let heuristics = module_graph
            .chunk_group_info()
            .chunking_heuristics()
            .await?;
        let heuristics = &*heuristics;
        // Merged modules only exist when module merging is enabled; computing `merged_modules()`
        // otherwise would force the (potentially expensive) merge analysis — and the module graph
        // isn't even built to support it (it only collects `is_mergeable` when merging is on). So
        // only resolve it when merging is enabled; the lookup below is only reached for modules
        // that were merged away, which can't happen when merging is off.
        let merged_modules = if *(*split_context.chunking_context)
            .is_module_merging_enabled()
            .await?
        {
            Some(module_graph.merged_modules().await?)
        } else {
            None
        };

        #[derive(Default)]
        struct GroupedChunkItems<'l> {
            chunk_items: Vec<&'l ChunkItemOrBatchWithInfo>,
            batch_group: Option<ResolvedVc<ChunkItemBatchGroup>>,
        }

        let mut grouped_chunk_items = FxIndexMap::<_, GroupedChunkItems<'_>>::default();

        enum Prepared {
            ChunkItem(MappedReadRef<ModuleToChunkGroups, Bitset>),
            Batch(ReadRef<ChunkItemBatchWithAsyncModuleInfo>),
            None,
        }

        // Helper Vec to keep ReadRefs on batches and allow references into them
        let prepared = chunk_items
            .iter()
            .copied()
            .map(async |item| {
                Ok(match item {
                    &ChunkItemOrBatchWithInfo::ChunkItem {
                        chunk_item:
                            ChunkItemWithAsyncModuleInfo {
                                module: Some(module),
                                ..
                            },
                        ..
                    } => Prepared::ChunkItem(
                        if let Some(module_chunk_groups) = module_chunk_groups.get(&module).await? {
                            module_chunk_groups
                        } else {
                            // Merged modules don't have a chunk group in chunk_group_info, so
                            // lookup using the original module. A module can only be missing here
                            // if it was merged away, which only happens
                            // when merging is enabled (so
                            // `merged_modules` is `Some`).
                            let original_module = merged_modules
                                .as_ref()
                                .context(
                                    "module has no chunk group and module merging is disabled, so \
                                     it cannot have been merged away",
                                )?
                                .get_original_module(module)
                                .await?
                                .context("every module should have a chunk group")?;
                            module_chunk_groups
                                .get(&original_module)
                                .await?
                                .context("every module should have a chunk group")?
                        },
                    ),
                    &ChunkItemOrBatchWithInfo::ChunkItem {
                        chunk_item: ChunkItemWithAsyncModuleInfo { module: None, .. },
                        ..
                    } => Prepared::None,
                    ChunkItemOrBatchWithInfo::Batch { batch, .. } => Prepared::Batch(batch.await?),
                })
            })
            .try_join()
            .await?;

        // Put chunk items into `grouped_chunk_items` based on their chunk groups
        for (chunk_item, prepared) in chunk_items.into_iter().zip(prepared.iter()) {
            let chunk_groups = match prepared {
                Prepared::None => None,
                Prepared::ChunkItem(data) => Some(&**data),
                Prepared::Batch(data) => data.chunk_groups.as_ref(),
            };
            let key = BuildHasherDefault::<FxHasher>::default().prehash(chunk_groups);
            grouped_chunk_items
                .entry(key)
                .or_default()
                .chunk_items
                .push(chunk_item);
        }

        let batch_group_read_refs = batch_groups.iter().try_join().await?;

        for (batch_group, batch_group_read_ref) in
            batch_groups.into_iter().zip(batch_group_read_refs.iter())
        {
            let data = &batch_group_read_ref.chunk_groups;
            let key = BuildHasherDefault::<FxHasher>::default().prehash(Some(data));
            grouped_chunk_items.entry(key).or_default().batch_group = Some(batch_group);
        }

        // Size limits are made consistent first, e.g. `max_merge_chunk_size` is limited to
        // `max_chunk_size`, so chunks bigger than `max_chunk_size` never become merge candidates.
        let chunking_config = chunking_config.normalized();
        let ChunkingConfig {
            min_chunk_size,
            max_chunk_count_per_group,
            max_merge_chunk_size,
            max_chunk_size,
            first_page_load_priority,
            priority_boost_percent,
            request_cost,
            ..
        } = chunking_config;

        // The initial candidates: one per set of chunk groups, or in `DevCommons` mode, the parts
        // of each set of chunk groups that the development heuristics split it into.
        let grouped_chunk_items: Vec<_> = match mode {
            CandidateMode::Production => grouped_chunk_items.into_iter().collect(),
            CandidateMode::DevCommons => {
                let mut split = Vec::new();
                for (key, group) in grouped_chunk_items {
                    if key.is_none() {
                        // Chunk items without a module (e.g. async loaders) are specific to this
                        // chunk group. Keep them in a chunk of their own.
                        make_chunk(
                            group.chunk_items,
                            group.batch_group.into_iter().collect(),
                            Vec::new(),
                            &mut String::new(),
                            &mut split_context,
                        )
                        .await?;
                        continue;
                    }
                    let GroupedChunkItems {
                        chunk_items,
                        batch_group,
                    } = group;
                    let mut batch_group = batch_group;
                    for bucket in dev_heuristic_buckets(chunk_items)? {
                        split.push((
                            key,
                            GroupedChunkItems {
                                chunk_items: bucket,
                                // Batch groups are only an optimization, keep them with the
                                // first part.
                                batch_group: batch_group.take(),
                            },
                        ));
                    }
                }
                split
            }
        };
        // Only in `DevCommons` mode: candidates of different sets of chunk groups may only be
        // merged when both are smaller than this.
        let cross_set_merge_limit = match mode {
            CandidateMode::Production => None,
            CandidateMode::DevCommons => Some(min_chunk_size),
        };

        if min_chunk_size == 0 && max_chunk_count_per_group == 0 {
            span.record("chunks", grouped_chunk_items.len());
            for (_, group) in grouped_chunk_items {
                let size = group
                    .chunk_items
                    .iter()
                    .map(|chunk_item| chunk_item.size())
                    .sum::<usize>();
                make_size_limited_chunk(
                    group.chunk_items,
                    group.batch_group.into_iter().collect(),
                    Vec::new(),
                    size,
                    min_chunk_size,
                    max_chunk_size,
                    &mut split_context,
                )
                .await?;
            }
        } else {
            let mut heap = grouped_chunk_items
                .into_iter()
                .map(
                    |(
                        key,
                        GroupedChunkItems {
                            chunk_items,
                            batch_group,
                        },
                    )| {
                        let size = chunk_items
                            .iter()
                            .map(|chunk_item| chunk_item.size())
                            .sum::<usize>();
                        ChunkCandidate {
                            size,
                            components: vec![ChunkComponent {
                                size,
                                chunk_items: chunk_items.clone(),
                                batch_groups: batch_group.into_iter().collect(),
                            }],
                            chunk_items,
                            batch_groups: batch_group.into_iter().collect(),
                            chunk_groups: key.map(Cow::Borrowed),
                        }
                    },
                )
                .collect::<BinaryHeap<_>>();

            span.record("chunks_before_limits", heap.len());

            if min_chunk_size != 0 || max_chunk_count_per_group != 0 {
                let mut chunks_to_merge = BinaryHeap::new();
                let mut chunks_to_merge_size = 0;

                // Determine chunk to merge
                loop {
                    if let Some(smallest) = heap.peek() {
                        // Chunks bigger than `max_chunk_size` are also bigger than
                        // `max_merge_chunk_size` (normalized), so they are never merged.
                        let chunk_over_limit =
                            max_merge_chunk_size != 0 && smallest.size > max_merge_chunk_size;
                        if chunk_over_limit {
                            break;
                        }
                        let merge_threshold = if min_chunk_size != 0 {
                            min_chunk_size
                        } else {
                            smallest.size
                        };
                        let too_many_chunks = max_chunk_count_per_group != 0
                            && heap.len() + chunks_to_merge_size / merge_threshold + 1
                                > max_chunk_count_per_group;
                        let too_small_chunk = min_chunk_size != 0 && smallest.size < min_chunk_size;
                        if too_many_chunks || too_small_chunk {
                            let ChunkCandidate {
                                size,
                                chunk_items,
                                batch_groups,
                                chunk_groups,
                                components,
                            } = heap.pop().unwrap();
                            chunks_to_merge_size += size;
                            chunks_to_merge.push(MergeCandidate::new(
                                size,
                                chunk_items,
                                batch_groups,
                                chunk_groups,
                                components,
                            ));
                            continue;
                        }
                    }
                    break;
                }

                let merge_threshold = if min_chunk_size != 0 {
                    min_chunk_size
                } else if let Some(smallest) = heap.peek() {
                    smallest.size
                } else if let Some(merge_threshold) =
                    chunks_to_merge_size.checked_div(max_chunk_count_per_group)
                {
                    merge_threshold
                } else {
                    unreachable!();
                };

                // Chunking-heuristics-derived constants for the maths below.
                //
                // The cost of a single request in transferred bytes.
                // Defaults to 200,000 bytes (200 KB).
                let c_req = request_cost
                    .unwrap_or(DEFAULT_ESTIMATED_REQUEST_COST_BYTES)
                    .min(i64::MAX as u64) as i64;

                // Default `P(N = 1)`: the probability that we request exactly 1 chunk group.
                // `firstPageLoadPriority` (a config percentage) maps to it; the default is 0.67
                // (~2/3).
                let default_p1 =
                    first_page_load_priority.map_or(0.67, |percent| percent as f64 / 100.0);

                // `priorityBoost` multiplier applied to `P(N = 1)` for priority routes; the default
                // is 1.5 (a 1.5x boost).
                let priority_boost =
                    priority_boost_percent.map_or(1.5, |percent| percent as f64 / 100.0);

                // If chunk group clusters are configured in `next.config.js` and the patterns
                // match at least one route.
                let has_clusters = heuristics.clusters.iter().any(|c| !c.is_empty());

                let mut iterations = 0;
                while chunks_to_merge.len() > 1 {
                    // Find best candidate
                    let mut selection: Vec<MergeCandidate<'_>> = Vec::new();
                    let mut best_combination = None;
                    while let Some(candidate) = chunks_to_merge.pop() {
                        // Exist early when no better overlaps are possible
                        if let Some((_, _, best_overlap, _)) = best_combination.as_ref() {
                            let candidate_best_possible_value = candidate.chunk_groups_len();

                            /// Limit combinational complexity
                            /// When we found a good merge combination we don't want to continue
                            /// searching forever since the combinational complexity would be
                            /// O(N^3). This limit makes it O(N * M * M) where M is the max
                            /// combinational complexity. With a small and constant M this is
                            /// effectively O(N).
                            const MAX_COMBINATIONAL_COMPLEXITY: usize = 32;

                            if *best_overlap > candidate_best_possible_value
                                || selection.len() > MAX_COMBINATIONAL_COMPLEXITY
                            {
                                chunks_to_merge.push(candidate);
                                break;
                            }
                        }

                        let is_big_candidate = candidate.size > merge_threshold;

                        // Check all combination with the new candidate
                        for (i, other) in selection.iter().enumerate() {
                            iterations += 1;
                            let overlap = overlap(&candidate.chunk_groups, &other.chunk_groups);
                            // It need to have at least one chunk group in common
                            if overlap < 1 {
                                continue;
                            }
                            // Bigger candidates are never merged with candidates of a different
                            // set of chunk groups, which would duplicate them.
                            if let Some(limit) = cross_set_merge_limit
                                && candidate.chunk_groups != other.chunk_groups
                                && (candidate.size >= limit || other.size >= limit)
                            {
                                continue;
                            }
                            // Merging must not create chunks bigger than `max_chunk_size`
                            if max_chunk_size != 0 && candidate.size + other.size > max_chunk_size {
                                continue;
                            }
                            // If the candidate is already big enough, avoid shrinking the sharing
                            if is_big_candidate && overlap != candidate.chunk_groups_len() {
                                continue;
                            }
                            if other.size > merge_threshold && overlap != other.chunk_groups_len() {
                                continue;
                            }
                            let a_groups = candidate.chunk_groups_len() as i64;
                            let a_size = candidate.size as i64;
                            let b_groups = other.chunk_groups_len() as i64;
                            let b_size = other.size as i64;
                            let o_groups = overlap as i64;
                            let groups = a_groups + b_groups - o_groups;
                            let a_rem = a_groups - o_groups;
                            let b_rem = b_groups - o_groups;

                            // See ./chunk_merging_cost_benefit.md for a description of how
                            // this works.

                            // If there are no overlapping groups, there is no benefit to
                            // merging - skip this process. Also, our code assumes that
                            // more than one group requests these chunks. If it was just
                            // one group requesting both it should already have been merged
                            // in `grouped_chunk_items` above.
                            if o_groups == 0 || groups < 2 {
                                continue;
                            }
                            let rem_g = groups - 1;

                            // If a single priority route references every chunk group in the
                            // overlap, we increase its P(N = 1) by
                            // `priorityBoost` (default 1.5x, and as a
                            // result reduce P(N = 2)). This is to encourage merging chunks used
                            // on these priority routes.

                            // `candidate` and `other` are both chunk items that we are considering
                            // merging. they are both requested by different chunk groups, we are
                            // optimising the overlap of these chunk groups. an example of something
                            // in `o_groups` would be a chunk group that requests both chunk items.

                            let mut is_priority_route = false;

                            // Distinct pairs between the sets X (a_rem), Y (b_rem) and Z (overlap)
                            // that are both in a cluster.
                            let (mut c_xx, mut c_xy, mut c_xz, mut c_yy, mut c_yz, mut c_zz) =
                                (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
                            if let (Some(a), Some(b)) =
                                (&candidate.chunk_groups, &other.chunk_groups)
                            {
                                let o = &**a & &**b; // `o_groups` (Z)

                                // if there is one chunk group in `o_groups` that is used by a
                                // priority route, we should prioritise merging these two chunk
                                // items.
                                is_priority_route = !o.is_disjoint(&heuristics.priority_routes);

                                if has_clusters {
                                    let x = &**a - &o; // a_rem groups: load only chunk A
                                    let y = &**b - &o; // b_rem groups: load only chunk B

                                    // Map each cluster to the candidate groups it contains.
                                    let mut cluster_groups: FxHashMap<u16, Bitset> =
                                        FxHashMap::default();
                                    for set in [&x, &y, &o] {
                                        for index in set.iter() {
                                            for &c in &heuristics.clusters[index as usize] {
                                                cluster_groups.entry(c).or_default().insert(index);
                                            }
                                        }
                                    }

                                    // Groups sharing >= 1 cluster with `index`, deduped across
                                    // clusters (excluding `index` itself) so each pair counts once.
                                    let pairs_with = |index: u32| {
                                        let mut p = Bitset::new();
                                        for &c in &heuristics.clusters[index as usize] {
                                            if let Some(groups) = cluster_groups.get(&c) {
                                                p |= groups;
                                            }
                                        }
                                        p.remove(index);
                                        p
                                    };

                                    for index in x.iter() {
                                        let p = pairs_with(index);
                                        c_xx += p.intersection_len(&x) as f64;
                                        c_xy += p.intersection_len(&y) as f64;
                                        c_xz += p.intersection_len(&o) as f64;
                                    }
                                    for index in y.iter() {
                                        let p = pairs_with(index);
                                        c_yy += p.intersection_len(&y) as f64;
                                        c_yz += p.intersection_len(&o) as f64;
                                    }
                                    for index in o.iter() {
                                        c_zz += pairs_with(index).intersection_len(&o) as f64;
                                    }
                                }
                            }

                            let paired_x = c_xx + c_xy + c_xz;
                            let paired_y = c_xy + c_yy + c_yz;
                            let paired_z = c_xz + c_yz + c_zz;

                            let p1 = if is_priority_route {
                                (default_p1 * priority_boost).min(1.0)
                            } else {
                                default_p1
                            };
                            let p2 = 1.0 - p1;

                            let c_req = c_req as f64;
                            let o = o_groups as f64;
                            let groups = groups as f64;
                            let rem_g = rem_g as f64;
                            let a_rem = a_rem as f64;
                            let b_rem = b_rem as f64;
                            let a_size = a_size as f64;
                            let b_size = b_size as f64;

                            /* transition_probability(source -> dest): probability that, after landing on a page
                            in the `source` set, the next navigation goes to the `dest` set.
                            `CLUSTER_NAVIGATION_PROBABILITY` of the time it stays within a cluster
                            (split across the source's pairs); the
                            rest spreads over the non-paired groups. With no pairs it is a uniform hop.

                            - pairs_to_dest: co-clustered pairs from source to dest
                            - source_pairs: all co-clustered pairs leaving source (its row sum)
                            - source_groups: number of groups in the source set
                            - dest_groups: groups in the dest set (minus 1 if source == dest) */
                            let transition_probability =
                                |pairs_to_dest: f64,
                                 source_pairs: f64,
                                 source_groups: f64,
                                 dest_groups: f64| {
                                    if source_pairs == 0.0 {
                                        // Source has no pairs: navigate uniformly.
                                        return dest_groups / rem_g;
                                    }
                                    let non_paired_from_source =
                                        rem_g * source_groups - source_pairs;
                                    if non_paired_from_source <= 0.0 {
                                        // Every other group is paired: all weight on the pairs.
                                        return pairs_to_dest / source_pairs;
                                    }
                                    let non_paired_from_source_to_dest =
                                        dest_groups * source_groups - pairs_to_dest;
                                    CLUSTER_NAVIGATION_PROBABILITY * (pairs_to_dest / source_pairs)
                                        + (1.0 - CLUSTER_NAVIGATION_PROBABILITY)
                                            * (non_paired_from_source_to_dest
                                                / non_paired_from_source)
                                };

                            let p_zz = transition_probability(c_zz, paired_z, o, o - 1.0);
                            let p_zx = transition_probability(c_xz, paired_z, o, a_rem);
                            let p_zy = transition_probability(c_yz, paired_z, o, b_rem);
                            let p_xz = transition_probability(c_xz, paired_x, a_rem, o);
                            let p_yz = transition_probability(c_yz, paired_y, b_rem, o);

                            let d1 = o / groups * c_req;
                            let d2 = (o * p_zz * c_req
                                - a_size * (a_rem * p_xz + o * p_zx)
                                - b_size * (b_rem * p_yz + o * p_zy))
                                / groups;

                            let value = p1 * d1 + p2 * d2;
                            // It need to have some runtime benefit of merging the chunks
                            if value < 0.0 {
                                continue;
                            }

                            if let Some((best_i1, best_i2, best_overlap, best_value)) =
                                best_combination.as_mut()
                            {
                                if (overlap.cmp(best_overlap))
                                    .then_with(|| value.total_cmp(best_value))
                                    == std::cmp::Ordering::Greater
                                {
                                    *best_i1 = i;
                                    *best_i2 = selection.len();
                                    *best_overlap = overlap;
                                    *best_value = value;
                                }
                            } else {
                                best_combination = Some((i, selection.len(), overlap, value));
                            }
                        }
                        selection.push(candidate);
                    }

                    let best_overlap = if let Some((best_i1, best_i2, best_overlap, _)) =
                        best_combination.as_ref()
                    {
                        let other = selection.swap_remove(*best_i2);
                        let mut candidate = selection.swap_remove(*best_i1);
                        // Merge other into candidate
                        let MergeCandidate {
                            size,
                            chunk_items,
                            mut batch_groups,
                            chunk_groups,
                            components: other_components,
                            ..
                        } = other;
                        candidate.components.extend(other_components);
                        candidate.size += size;
                        candidate.chunk_items.extend(chunk_items);
                        if batch_groups.len() + candidate.batch_groups.len() > 16 {
                            let mut set = take(&mut candidate.batch_groups)
                                .into_iter()
                                .collect::<FxIndexSet<_>>();
                            set.extend(batch_groups);
                            candidate.batch_groups = set.into_iter().collect();
                        } else {
                            batch_groups.retain(|batch_group| {
                                !candidate.batch_groups.contains(batch_group)
                            });
                            candidate.batch_groups.extend(batch_groups);
                        }
                        candidate.set_chunk_groups(merge_chunk_groups(
                            &candidate.chunk_groups,
                            &chunk_groups,
                        ));

                        // Merged candidate is pushed back into the queue
                        chunks_to_merge.push(candidate);

                        *best_overlap
                    } else {
                        u64::MAX
                    };
                    for unused in selection {
                        // Candidates from selection that are already big enough move into the
                        // heap again when no more merges are expected.
                        // Since we can only merge into big enough candates when overlap ==
                        // chunk_groups_len we can use that as condition.
                        if unused.size > merge_threshold && unused.chunk_groups_len() > best_overlap
                        {
                            heap.push(ChunkCandidate {
                                size: unused.size,
                                chunk_items: unused.chunk_items,
                                batch_groups: unused.batch_groups,
                                chunk_groups: unused.chunk_groups,
                                components: unused.components,
                            });
                        } else {
                            chunks_to_merge.push(unused);
                        }
                    }
                    if best_combination.is_none() {
                        // No merges possible
                        break;
                    }
                }
                span.record("merge_iterations", iterations);

                let mut remained = Vec::new();
                for candidate in chunks_to_merge.into_iter() {
                    // The remained chunk mixes all sets of chunk groups, so in `DevCommons` mode
                    // it only takes candidates that are smaller than `min_chunk_size`.
                    if candidate.size > merge_threshold
                        || cross_set_merge_limit.is_some_and(|limit| candidate.size >= limit)
                    {
                        let MergeCandidate {
                            size,
                            chunk_items,
                            batch_groups,
                            chunk_groups,
                            components,
                            ..
                        } = candidate;
                        heap.push(ChunkCandidate {
                            size,
                            chunk_items,
                            batch_groups,
                            chunk_groups,
                            components,
                        });
                    } else {
                        remained.push(candidate);
                    }
                }

                // Left-over chunks are merged together forming the remained chunk(s), which include
                // all modules that are not sharable. When they are bigger than `max_chunk_size`
                // together, they are grouped deterministically into multiple remained chunks.
                for group in
                    group_remained_candidates(remained, min_chunk_size, max_chunk_size).await?
                {
                    let mut remained_size = 0;
                    let mut remained_chunk_items = Vec::new();
                    let mut remained_batch_groups = FxIndexSet::default();
                    let mut remained_components = Vec::new();
                    for MergeCandidate {
                        size,
                        chunk_items,
                        batch_groups,
                        components,
                        ..
                    } in group
                    {
                        remained_size += size;
                        remained_chunk_items.extend(chunk_items);
                        remained_batch_groups.extend(batch_groups);
                        remained_components.extend(components);
                    }
                    if remained_chunk_items.is_empty() {
                        continue;
                    }
                    heap.push(ChunkCandidate {
                        size: remained_size,
                        chunk_items: remained_chunk_items,
                        batch_groups: remained_batch_groups.into_iter().collect(),
                        chunk_groups: None,
                        components: remained_components,
                    });
                }
            }

            span.record("chunks", heap.len());

            // Emit the chunks in a canonical order: by the smallest sort key of their items (see
            // `smallest_sort_key`), or of their batch groups when no item has a key (see
            // `batch_group_sort_key`). The order of the heap's own iterator depends on the sizes
            // of all candidates, so a size change of one chunk would reorder the chunk list of the
            // chunk group, and with it every output that lists these chunks. A module is in at
            // most one candidate, so the keys of the candidates are unique.
            let mut keyed_candidates = heap
                .into_vec()
                .into_iter()
                .map(async |candidate| {
                    let mut smallest = smallest_sort_key(&candidate.chunk_items).await?;
                    if smallest.is_none() {
                        for batch_group in &candidate.batch_groups {
                            if let Some(key) = batch_group_sort_key(**batch_group).await?
                                && smallest.as_ref().is_none_or(|smallest| &key < smallest)
                            {
                                smallest = Some(key);
                            }
                        }
                    }
                    Ok((smallest, candidate))
                })
                .try_join()
                .await?;
            // Only a candidate without any keyed item or batch group keeps its heap order here.
            keyed_candidates.sort_by(|(a, _), (b, _)| a.cmp(b));

            let mut total_size = 0;
            for ChunkCandidate {
                chunk_items,
                batch_groups,
                size,
                components,
                ..
            } in keyed_candidates.into_iter().map(|(_, candidate)| candidate)
            {
                total_size += size;
                // Only chunks that were not merged can be bigger than `max_chunk_size`, since
                // merging respects it. Merged chunks also emit their components as component
                // chunks when enabled.
                make_size_limited_chunk(
                    chunk_items,
                    batch_groups.into_vec(),
                    components,
                    size,
                    min_chunk_size,
                    max_chunk_size,
                    &mut split_context,
                )
                .await?;
            }
            span.record("total_size", total_size);
        }

        Ok(())
    }
    .instrument(span_outer)
    .await
}

/// Groups the left-over merge candidates that form the remained chunk(s). This is a single group,
/// unless they are bigger than `max_chunk_size` together. Then they are grouped deterministically,
/// keyed by the smallest sort key of each candidate (see [`smallest_sort_key`]), the same key that
/// orders the emitted chunks, see [`deterministic_grouping`].
/// Candidates are never split, so their components are kept.
async fn group_remained_candidates<'l>(
    remained: Vec<MergeCandidate<'l>>,
    min_chunk_size: usize,
    max_chunk_size: usize,
) -> Result<SmallVec<[Vec<MergeCandidate<'l>>; 1]>> {
    let total_size = remained
        .iter()
        .map(|candidate| candidate.size)
        .sum::<usize>();
    if remained.is_empty() {
        return Ok(SmallVec::new());
    }
    if max_chunk_size == 0 || total_size <= max_chunk_size {
        return Ok(smallvec![remained]);
    }
    let keyed = remained
        .into_iter()
        .map(async |candidate| {
            let key = smallest_sort_key(&candidate.chunk_items)
                .await?
                .unwrap_or_default();
            let size = candidate.size;
            Ok((candidate, key, size))
        })
        .try_join()
        .await?;
    Ok(deterministic_grouping(
        keyed,
        min_chunk_size,
        max_chunk_size,
    ))
}

/// Returns the smallest sort key of the chunk items (see `item_sort_key`: the identifier of a chunk
/// item, or of the first chunk item of a batch), or `None` when no item has a key.
async fn smallest_sort_key(chunk_items: &[&ChunkItemOrBatchWithInfo]) -> Result<Option<RcStr>> {
    let mut smallest: Option<RcStr> = None;
    for item in chunk_items {
        if let Some(key) = item_sort_key(item).await?
            && smallest.as_ref().is_none_or(|smallest| &key < smallest)
        {
            smallest = Some(key);
        }
    }
    Ok(smallest)
}

/// Creates a chunk from `chunk_items` (with a total size of `size`), or several chunks when `size`
/// is bigger than `max_chunk_size` (unless that is `0`).
///
/// Oversized chunks are split deterministically by the module identifiers of their chunk items,
/// preferring chunks of at least `min_chunk_size`, see [`deterministic_grouping`]. Batches are
/// expanded into their chunk items for that. Since only chunks that were not merged are oversized,
/// they have no components. The split chunks get no batch groups, which are only an optimization.
async fn make_size_limited_chunk<'l>(
    chunk_items: Vec<&'l ChunkItemOrBatchWithInfo>,
    batch_groups: Vec<ResolvedVc<ChunkItemBatchGroup>>,
    components: Vec<ChunkComponent<'l>>,
    size: usize,
    min_chunk_size: usize,
    max_chunk_size: usize,
    split_context: &mut SplitContext<'_>,
) -> Result<()> {
    if max_chunk_size == 0 || size <= max_chunk_size {
        return make_chunk(
            chunk_items,
            batch_groups,
            components,
            &mut String::new(),
            split_context,
        )
        .await;
    }

    let expanded = expand_batches(
        chunk_items,
        split_context.ty,
        split_context.chunking_context,
    )
    .await?;
    let keyed_items = expanded
        .iter()
        .map(|item| match item {
            ChunkItemOrBatchWithInfo::ChunkItem {
                asset_ident, size, ..
            } => Ok((item, asset_ident, *size)),
            ChunkItemOrBatchWithInfo::Batch { .. } => bail!("batches should have been expanded"),
        })
        .collect::<Result<Vec<_>>>()?;
    for part in deterministic_grouping(keyed_items, min_chunk_size, max_chunk_size) {
        make_chunk(
            part,
            Vec::new(),
            Vec::new(),
            &mut String::new(),
            split_context,
        )
        .await?;
    }
    Ok(())
}

struct ChunkCandidate<'l> {
    size: usize,
    chunk_items: Vec<&'l ChunkItemOrBatchWithInfo>,
    batch_groups: SmallVec<[ResolvedVc<ChunkItemBatchGroup>; 1]>,
    chunk_groups: Option<Cow<'l, Bitset>>,
    /// Original groups this candidate covers; one per chunk, > 1 once merged.
    components: Vec<ChunkComponent<'l>>,
}

impl Ord for ChunkCandidate<'_> {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.size.cmp(&other.size).reverse()
    }
}

impl PartialOrd for ChunkCandidate<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Eq for ChunkCandidate<'_> {}

impl PartialEq for ChunkCandidate<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.size == other.size
    }
}

struct MergeCandidate<'l> {
    size: usize,
    chunk_items: Vec<&'l ChunkItemOrBatchWithInfo>,
    batch_groups: SmallVec<[ResolvedVc<ChunkItemBatchGroup>; 1]>,
    chunk_groups: Option<Cow<'l, Bitset>>,
    /// The number of chunk groups in `chunk_groups` (0 for `None`). Counting the bits takes time
    /// proportional to the size of the bitset, and the heap ordering and the merge loop need this
    /// value very often, so it is computed once and updated together with `chunk_groups`.
    chunk_groups_len: u64,
    /// Original groups this candidate covers; one per chunk, > 1 once merged.
    components: Vec<ChunkComponent<'l>>,
}

impl<'l> MergeCandidate<'l> {
    fn new(
        size: usize,
        chunk_items: Vec<&'l ChunkItemOrBatchWithInfo>,
        batch_groups: SmallVec<[ResolvedVc<ChunkItemBatchGroup>; 1]>,
        chunk_groups: Option<Cow<'l, Bitset>>,
        components: Vec<ChunkComponent<'l>>,
    ) -> Self {
        Self {
            size,
            chunk_items,
            batch_groups,
            chunk_groups_len: count_chunk_groups(&chunk_groups),
            chunk_groups,
            components,
        }
    }

    fn chunk_groups_len(&self) -> u64 {
        self.chunk_groups_len
    }

    /// Replaces the chunk groups and updates the cached `chunk_groups_len`.
    fn set_chunk_groups(&mut self, chunk_groups: Option<Cow<'l, Bitset>>) {
        self.chunk_groups_len = count_chunk_groups(&chunk_groups);
        self.chunk_groups = chunk_groups;
    }
}

fn count_chunk_groups(chunk_groups: &Option<Cow<'_, Bitset>>) -> u64 {
    chunk_groups
        .as_ref()
        .map_or(0, |chunk_groups| chunk_groups.count_ones() as u64)
}

impl Ord for MergeCandidate<'_> {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.chunk_groups_len()
            .cmp(&other.chunk_groups_len())
            .then_with(|| self.size.cmp(&other.size).reverse())
    }
}

impl PartialOrd for MergeCandidate<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Eq for MergeCandidate<'_> {}

impl PartialEq for MergeCandidate<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.size == other.size
    }
}

fn overlap(chunk_groups: &Option<Cow<'_, Bitset>>, chunk_groups2: &Option<Cow<'_, Bitset>>) -> u64 {
    if let (Some(chunk_groups), Some(chunk_groups2)) = (chunk_groups, chunk_groups2) {
        chunk_groups.intersection_len(chunk_groups2) as u64
    } else {
        0
    }
}

fn merge_chunk_groups<'l>(
    chunk_groups: &Option<Cow<'l, Bitset>>,
    chunk_groups2: &Option<Cow<'l, Bitset>>,
) -> Option<Cow<'l, Bitset>> {
    if let (Some(chunk_groups), Some(chunk_groups2)) = (chunk_groups, chunk_groups2) {
        let l = chunk_groups.as_ref();
        let r = chunk_groups2.as_ref();
        Some(Cow::Owned(l & r))
    } else {
        None
    }
}
