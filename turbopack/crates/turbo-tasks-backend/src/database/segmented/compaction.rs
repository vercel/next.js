//! Selective per-segment compaction for [`SegmentedDatabase`].
//!
//! Compaction folds the active delta log and any incoming snapshot items into new immutable
//! segment generations (`seg-{seg:04x}-{gen:08x}.{meta,data}`) and `TaskCache` hash-table shards
//! (`ht-{shard:02x}-{gen:08x}.bin`):
//!
//! - **Cold / empty-delta full writes** use a lock-free parallel partition across shards.
//! - **Incremental compactions** evaluate each segment independently against churn thresholds
//!   (`SEG_COMPACT_MIN_DIRTY_BYTES`, `12.5%` of segment size, `SEG_COMPACT_MIN_DIRTY_TASKS`):
//!   hot/new segments rewrite via parallel raw-copy `write_segment`, empty segments are dropped
//!   from the manifest, and cold segments stream their few delta entries raw into `delta-{gen+1}`.

use std::{sync::Arc, time::Instant};

use anyhow::Result;
use rustc_hash::{FxHashMap, FxHashSet};
use turbo_persistence::CommitStats;
use turbo_tasks::{TaskId, parallel};

use crate::{
    backend::TtlCounter,
    database::segmented::{
        BaseState, DELTA_COMPACT_DEAD_BYTES, DbSnapshot, SEG_COMPACT_MIN_DIRTY_BYTES,
        SEG_COMPACT_MIN_DIRTY_TASKS, SegmentedDatabase,
        delta::{
            CarryDeltaEntry, DFLAG_DELETED, DFLAG_HAS_DATA, DFLAG_HAS_HASH, DFLAG_HAS_META,
            DFLAG_REPLACED, DeltaState, PendingItem, PendingPayload, prev_delta_state,
            write_carried_delta,
        },
        hash_table::{HT_SHARDS, HashTableShard, ht_shard_index, write_ht_shard},
        log_enabled,
        segment::{
            SEGMENT_TASKS, SegmentFile, SegmentKind, SegmentSlotUpdate, SegmentUpdates,
            task_id_to_seg, write_segment,
        },
    },
};

type SegJob = (u32, u32, Vec<(u32, SegmentSlotUpdate)>);
type WrittenSegment = (u32, u32, Option<(Arc<SegmentFile>, u64)>);

struct CompactionPlan {
    meta_entries_by_seg: Vec<Vec<(u32, SegmentSlotUpdate)>>,
    data_entries_by_seg: Vec<Vec<(u32, SegmentSlotUpdate)>>,
    ht_adds_by_shard: [Vec<(u64, TaskId)>; HT_SHARDS],
    ht_deletes_by_shard: [FxHashSet<TaskId>; HT_SHARDS],
    carry_entries: Vec<CarryDeltaEntry>,
    carry_deleted_hashes: Vec<(u64, TaskId)>,
    incoming_count: usize,
}

impl CompactionPlan {
    fn new(num_segments: usize, incoming_count: usize) -> Self {
        Self {
            meta_entries_by_seg: (0..num_segments).map(|_| Vec::new()).collect(),
            data_entries_by_seg: (0..num_segments).map(|_| Vec::new()).collect(),
            ht_adds_by_shard: std::array::from_fn(|_| Vec::new()),
            ht_deletes_by_shard: std::array::from_fn(|_| FxHashSet::default()),
            carry_entries: Vec::new(),
            carry_deleted_hashes: Vec::new(),
            incoming_count,
        }
    }
}

/// Fast parallel partitioning path for cold builds & post-compaction full writes: avoids building
/// a global `HashMap` across millions of tasks.
fn partition_cold_build(
    shard_vecs: Vec<Vec<PendingItem>>,
    num_slots_total: usize,
    num_segments: usize,
) -> CompactionPlan {
    struct ShardPartition {
        count: usize,
        meta: Vec<Vec<(u32, SegmentSlotUpdate)>>,
        data: Vec<Vec<(u32, SegmentSlotUpdate)>>,
        ht_adds: [Vec<(u64, TaskId)>; HT_SHARDS],
        ht_deletes: [Vec<TaskId>; HT_SHARDS],
    }

    let partitions: Vec<ShardPartition> = parallel::map_collect_owned(shard_vecs, |shard| {
        let count = shard.len();
        let mut meta: Vec<Vec<(u32, SegmentSlotUpdate)>> =
            (0..num_segments).map(|_| Vec::new()).collect();
        let mut data: Vec<Vec<(u32, SegmentSlotUpdate)>> =
            (0..num_segments).map(|_| Vec::new()).collect();
        let mut ht_adds: [Vec<(u64, TaskId)>; HT_SHARDS] = std::array::from_fn(|_| Vec::new());
        let mut ht_deletes: [Vec<TaskId>; HT_SHARDS] = std::array::from_fn(|_| Vec::new());

        for item in shard {
            let tid = item.task_id();
            let raw_id = *tid;
            if raw_id == 0 || (raw_id as usize) > num_slots_total {
                continue;
            }
            let (seg_id, local_idx) = task_id_to_seg(raw_id);
            let local_u32 = local_idx as u32;
            let seg_idx = seg_id as usize;
            match item {
                PendingItem::Delete { task_type_hash, .. } => {
                    ht_deletes[ht_shard_index(task_type_hash)].push(tid);
                    meta[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
                    data[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
                }
                PendingItem::Put {
                    meta: m,
                    data: d,
                    task_type_hash,
                    ..
                } => {
                    if let Some(h) = task_type_hash {
                        ht_adds[ht_shard_index(h)].push((h, tid));
                    }
                    if let Some(mb) = m {
                        meta[seg_idx].push((local_u32, SegmentSlotUpdate::Payload(mb)));
                    }
                    if let Some(db) = d {
                        data[seg_idx].push((local_u32, SegmentSlotUpdate::Payload(db)));
                    }
                }
            }
        }

        ShardPartition {
            count,
            meta,
            data,
            ht_adds,
            ht_deletes,
        }
    });

    let total: usize = partitions.iter().map(|p| p.count).sum();
    let mut plan = CompactionPlan::new(num_segments, total);
    for mut p in partitions {
        for seg_idx in 0..num_segments {
            if !p.meta[seg_idx].is_empty() {
                plan.meta_entries_by_seg[seg_idx].append(&mut p.meta[seg_idx]);
            }
            if !p.data[seg_idx].is_empty() {
                plan.data_entries_by_seg[seg_idx].append(&mut p.data[seg_idx]);
            }
        }
        for s in 0..HT_SHARDS {
            if !p.ht_adds[s].is_empty() {
                plan.ht_adds_by_shard[s].append(&mut p.ht_adds[s]);
            }
            plan.ht_deletes_by_shard[s].extend(p.ht_deletes[s].drain(..));
        }
    }
    plan
}

/// Decides which segments cross the selective compaction thresholds (`4 MiB`, `12.5%` of segment
/// size, `4,096` dirty tasks, or new segments), with a 50%-of-dirty-bytes progress guarantee so
/// large deltas always shrink meaningfully.
fn select_segments_to_compact(
    base: &BaseState,
    delta: &DeltaState,
    incoming_by_id: &FxHashMap<TaskId, PendingItem>,
    num_slots_total: usize,
    num_segments: usize,
    force_all: bool,
) -> Vec<bool> {
    let mut compact_seg = vec![force_all; num_segments];
    if force_all {
        return compact_seg;
    }

    let mut seg_dirty_bytes = vec![0u64; num_segments];
    let mut seg_dirty_tasks = vec![0usize; num_segments];

    for (&tid, &loc) in &delta.locs {
        if incoming_by_id.contains_key(&tid) {
            continue;
        }
        let raw_id = *tid;
        if raw_id == 0 || (raw_id as usize) > num_slots_total {
            continue;
        }
        let s = task_id_to_seg(raw_id).0 as usize;
        seg_dirty_tasks[s] += 1;
        seg_dirty_bytes[s] += loc.blob_bytes();
    }
    for (&tid, item) in incoming_by_id {
        let raw_id = *tid;
        if raw_id == 0 || (raw_id as usize) > num_slots_total {
            continue;
        }
        let s = task_id_to_seg(raw_id).0 as usize;
        seg_dirty_tasks[s] += 1;
        if let PendingItem::Put { meta, data, .. } = item {
            seg_dirty_bytes[s] += meta.as_ref().map_or(0, PendingPayload::byte_len)
                + data.as_ref().map_or(0, PendingPayload::byte_len);
        }
    }

    let mut total_dirty_bytes = 0u64;
    let mut compacted_bytes = 0u64;
    for s in 0..num_segments {
        if seg_dirty_tasks[s] == 0 {
            continue;
        }
        total_dirty_bytes += seg_dirty_bytes[s];
        let old_meta_b = base
            .meta_segments
            .get(s)
            .and_then(|o| o.as_ref())
            .map_or(0, |seg| seg.file_bytes());
        let old_data_b = base
            .data_segments
            .get(s)
            .and_then(|o| o.as_ref())
            .map_or(0, |seg| seg.file_bytes());
        let old_total = old_meta_b + old_data_b;
        let is_new_seg = old_total == 0;
        if is_new_seg
            || seg_dirty_bytes[s] >= SEG_COMPACT_MIN_DIRTY_BYTES
            || seg_dirty_bytes[s].saturating_mul(8) >= old_total
            || seg_dirty_tasks[s] >= SEG_COMPACT_MIN_DIRTY_TASKS
        {
            compact_seg[s] = true;
            compacted_bytes += seg_dirty_bytes[s];
        }
    }

    // Guarantee progress: if delta size was large, compact the hottest remaining segments until at
    // least half of all dirty bytes are retired.
    if total_dirty_bytes >= DELTA_COMPACT_DEAD_BYTES && compacted_bytes * 2 < total_dirty_bytes {
        let mut remaining: Vec<(u64, usize)> = (0..num_segments)
            .filter(|&s| !compact_seg[s] && seg_dirty_tasks[s] > 0)
            .map(|s| (seg_dirty_bytes[s], s))
            .collect();
        remaining.sort_unstable_by_key(|a| std::cmp::Reverse(a.0));
        for (b, s) in remaining {
            compact_seg[s] = true;
            compacted_bytes += b;
            if compacted_bytes * 2 >= total_dirty_bytes {
                break;
            }
        }
    }

    compact_seg
}

/// Merges existing delta entries with incoming snapshot items, routing each task either to its
/// compacted segment / HT shard or to raw carry-forward in `delta-{gen+1}.log`.
fn plan_incremental_compaction(
    cur_snap: &DbSnapshot,
    shard_vecs: Vec<Vec<PendingItem>>,
    num_slots_total: usize,
    num_segments: usize,
    force_all: bool,
) -> CompactionPlan {
    let mut incoming_by_id: FxHashMap<TaskId, PendingItem> = FxHashMap::default();
    let mut incoming_count = 0usize;
    for shard in shard_vecs {
        for item in shard {
            incoming_count += 1;
            incoming_by_id.insert(item.task_id(), item);
        }
    }

    let compact_seg = select_segments_to_compact(
        &cur_snap.base,
        &cur_snap.delta,
        &incoming_by_id,
        num_slots_total,
        num_segments,
        force_all,
    );
    let mut plan = CompactionPlan::new(num_segments, incoming_count);

    // Route prior delta deleted_hashes to either compacted HT shards or carry-forward.
    for &(old_hash, tid) in &cur_snap.delta.deleted_hashes {
        let raw_id = *tid;
        let seg_idx = if raw_id > 0 && (raw_id as usize) <= num_slots_total {
            task_id_to_seg(raw_id).0 as usize
        } else {
            usize::MAX
        };
        if seg_idx < num_segments && !compact_seg[seg_idx] {
            plan.carry_deleted_hashes.push((old_hash, tid));
        } else {
            plan.ht_deletes_by_shard[ht_shard_index(old_hash)].insert(tid);
        }
    }

    // 1. Fold delta entries not superseded by `incoming_by_id`.
    for (&tid, &loc) in &cur_snap.delta.locs {
        if incoming_by_id.contains_key(&tid) {
            continue;
        }
        let raw_id = *tid;
        if raw_id == 0 || (raw_id as usize) > num_slots_total {
            continue;
        }
        let (seg_id, local_idx) = task_id_to_seg(raw_id);
        let local_u32 = local_idx as u32;
        let seg_idx = seg_id as usize;

        if !compact_seg[seg_idx] {
            plan.carry_entries
                .push(CarryDeltaEntry::from_delta_loc(tid, loc));
            continue;
        }

        if (loc.flags & DFLAG_DELETED) != 0 {
            plan.meta_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
            plan.data_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
            continue;
        }
        if (loc.flags & DFLAG_HAS_HASH) != 0 {
            plan.ht_adds_by_shard[ht_shard_index(loc.task_hash)].push((loc.task_hash, tid));
        }
        if (loc.flags & DFLAG_HAS_META) != 0 {
            plan.meta_entries_by_seg[seg_idx].push((
                local_u32,
                SegmentSlotUpdate::DeltaRaw {
                    abs_off: loc.meta_abs_off,
                    len_raw: loc.meta_len_raw,
                },
            ));
        } else if (loc.flags & DFLAG_REPLACED) != 0 {
            plan.meta_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
        }
        if (loc.flags & DFLAG_HAS_DATA) != 0 {
            plan.data_entries_by_seg[seg_idx].push((
                local_u32,
                SegmentSlotUpdate::DeltaRaw {
                    abs_off: loc.data_abs_off,
                    len_raw: loc.data_len_raw,
                },
            ));
        } else if (loc.flags & DFLAG_REPLACED) != 0 {
            plan.data_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
        }
    }

    // 2. Fold incoming items (merged with any earlier delta_loc for the same TaskId).
    for (tid, item) in incoming_by_id {
        let raw_id = *tid;
        if raw_id == 0 || (raw_id as usize) > num_slots_total {
            continue;
        }
        let (seg_id, local_idx) = task_id_to_seg(raw_id);
        let local_u32 = local_idx as u32;
        let seg_idx = seg_id as usize;
        let prev_delta = cur_snap.delta.locs.get(&tid).copied();

        if !compact_seg[seg_idx] {
            match item {
                PendingItem::Delete { task_type_hash, .. } => {
                    plan.carry_deleted_hashes.push((task_type_hash, tid));
                    if let Some(p) = prev_delta
                        && (p.flags & DFLAG_HAS_HASH) != 0
                    {
                        plan.carry_deleted_hashes.push((p.task_hash, tid));
                    }
                    plan.carry_entries.push(CarryDeltaEntry::deleted(tid));
                }
                PendingItem::Put {
                    meta,
                    data,
                    task_type_hash,
                    ..
                } => {
                    plan.carry_entries.push(CarryDeltaEntry::from_merged_put(
                        tid,
                        prev_delta,
                        meta,
                        data,
                        task_type_hash,
                    ));
                }
            }
            continue;
        }

        match item {
            PendingItem::Delete { task_type_hash, .. } => {
                plan.ht_deletes_by_shard[ht_shard_index(task_type_hash)].insert(tid);
                if let Some(p) = prev_delta
                    && (p.flags & DFLAG_HAS_HASH) != 0
                {
                    plan.ht_deletes_by_shard[ht_shard_index(p.task_hash)].insert(tid);
                }
                plan.meta_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
                plan.data_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
            }
            PendingItem::Put {
                meta,
                data,
                task_type_hash,
                ..
            } => {
                let (replaced, prev_live) = prev_delta_state(prev_delta);
                if let Some(h) = task_type_hash {
                    plan.ht_adds_by_shard[ht_shard_index(h)].push((h, tid));
                } else if let Some(p) = prev_live
                    && (p.flags & DFLAG_HAS_HASH) != 0
                {
                    plan.ht_adds_by_shard[ht_shard_index(p.task_hash)].push((p.task_hash, tid));
                }

                if let Some(m) = meta {
                    plan.meta_entries_by_seg[seg_idx]
                        .push((local_u32, SegmentSlotUpdate::Payload(m)));
                } else if let Some(p) = prev_live
                    && (p.flags & DFLAG_HAS_META) != 0
                {
                    plan.meta_entries_by_seg[seg_idx].push((
                        local_u32,
                        SegmentSlotUpdate::DeltaRaw {
                            abs_off: p.meta_abs_off,
                            len_raw: p.meta_len_raw,
                        },
                    ));
                } else if replaced {
                    plan.meta_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
                }

                if let Some(d) = data {
                    plan.data_entries_by_seg[seg_idx]
                        .push((local_u32, SegmentSlotUpdate::Payload(d)));
                } else if let Some(p) = prev_live
                    && (p.flags & DFLAG_HAS_DATA) != 0
                {
                    plan.data_entries_by_seg[seg_idx].push((
                        local_u32,
                        SegmentSlotUpdate::DeltaRaw {
                            abs_off: p.data_abs_off,
                            len_raw: p.data_len_raw,
                        },
                    ));
                } else if replaced {
                    plan.data_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
                }
            }
        }
    }

    plan
}

fn plan_segment_jobs(
    entries_by_seg: Vec<Vec<(u32, SegmentSlotUpdate)>>,
    gens: &[u32],
) -> Vec<SegJob> {
    entries_by_seg
        .into_iter()
        .enumerate()
        .filter(|(_, entries)| !entries.is_empty())
        .map(|(seg_idx, entries)| (seg_idx as u32, gens[seg_idx] + 1, entries))
        .collect()
}

enum CompactionJob {
    Meta(SegJob),
    Data(SegJob),
    Ht(usize, u32),
}

enum CompactionJobOutput {
    Meta(WrittenSegment),
    Data(WrittenSegment),
    Ht(usize, u32, Arc<HashTableShard>, u64),
}

fn apply_segment_result(
    (seg_id, new_gen, wrote): WrittenSegment,
    next_segs: &mut [Option<Arc<SegmentFile>>],
    manifest_gens: &mut [u32],
    obsolete_segs: &mut Vec<Arc<SegmentFile>>,
    bytes_written: &mut u64,
    bytes_deleted: &mut u64,
    dropped_empty_segs: &mut usize,
) {
    let idx = seg_id as usize;
    match wrote {
        Some((new_seg, written)) => {
            *bytes_written += written;
            if let Some(old) = next_segs[idx].replace(new_seg) {
                *bytes_deleted += old.file_bytes();
                obsolete_segs.push(old);
            }
            manifest_gens[idx] = new_gen;
        }
        None => {
            *dropped_empty_segs += 1;
            if let Some(old) = next_segs[idx].take() {
                *bytes_deleted += old.file_bytes();
                obsolete_segs.push(old);
            }
            manifest_gens[idx] = 0;
        }
    }
}

pub(crate) fn compact_dirty_segments(
    db: &SegmentedDatabase,
    cur_snap: Arc<DbSnapshot>,
    shard_vecs: Vec<Vec<PendingItem>>,
    new_next_id: u32,
    gc_roots: &[(TaskId, TtlCounter)],
    force_all: bool,
    persist_started: Instant,
) -> Result<CommitStats> {
    let num_slots_total = new_next_id.saturating_sub(1) as usize;
    let num_segments = num_slots_total.div_ceil(SEGMENT_TASKS);

    let plan = if cur_snap.delta.is_empty() && force_all {
        partition_cold_build(shard_vecs, num_slots_total, num_segments)
    } else {
        plan_incremental_compaction(
            &cur_snap,
            shard_vecs,
            num_slots_total,
            num_segments,
            force_all,
        )
    };

    let mut next_manifest = db.manifest.lock().clone();
    next_manifest.next_free_task_id = new_next_id;
    next_manifest.gc_roots = gc_roots.to_vec();
    if next_manifest.meta_seg_gens.len() < num_segments {
        next_manifest.meta_seg_gens.resize(num_segments, 0);
    }
    if next_manifest.data_seg_gens.len() < num_segments {
        next_manifest.data_seg_gens.resize(num_segments, 0);
    }

    let meta_jobs = plan_segment_jobs(plan.meta_entries_by_seg, &next_manifest.meta_seg_gens);
    let data_jobs = plan_segment_jobs(plan.data_entries_by_seg, &next_manifest.data_seg_gens);
    let ht_jobs: Vec<(usize, u32)> = (0..HT_SHARDS)
        .filter(|&s| {
            !plan.ht_adds_by_shard[s].is_empty() || !plan.ht_deletes_by_shard[s].is_empty()
        })
        .map(|s| (s, next_manifest.ht_gens[s] + 1))
        .collect();

    let meta_jobs_count = meta_jobs.len();
    let data_jobs_count = data_jobs.len();
    let ht_jobs_count = ht_jobs.len();
    let carried_count = plan.carry_entries.len();
    let delta_reader = cur_snap.delta.reader.as_deref();

    // Dispatch all Meta, Data, and HT file writes in one flat parallel batch on the shared
    // tokio pool (`turbo_tasks::parallel`) for balanced scheduling without a separate thread pool.
    let mut all_jobs = Vec::with_capacity(meta_jobs_count + data_jobs_count + ht_jobs_count);
    all_jobs.extend(meta_jobs.into_iter().map(CompactionJob::Meta));
    all_jobs.extend(data_jobs.into_iter().map(CompactionJob::Data));
    all_jobs.extend(ht_jobs.into_iter().map(|(s, g)| CompactionJob::Ht(s, g)));

    let workers = parallel::available_parallelism().map_or(4, |n| n.get());
    let parallel_blocks = all_jobs.len() < workers;
    let ht_adds = &plan.ht_adds_by_shard;
    let ht_deletes = &plan.ht_deletes_by_shard;

    let job_results: Result<Vec<CompactionJobOutput>> =
        parallel::map_collect_owned(all_jobs, |job| match job {
            CompactionJob::Meta((seg_id, new_gen, entries)) => {
                let start = (seg_id as usize) * SEGMENT_TASKS;
                let slots = num_slots_total.saturating_sub(start).min(SEGMENT_TASKS);
                let upd = SegmentUpdates::from_entries(slots, entries);
                let old = cur_snap
                    .base
                    .meta_segments
                    .get(seg_id as usize)
                    .and_then(|o| o.as_deref());
                let wrote = write_segment(
                    &db.dir,
                    seg_id,
                    new_gen,
                    SegmentKind::Meta,
                    slots,
                    old,
                    &upd,
                    delta_reader,
                    parallel_blocks,
                )?;
                drop(upd);
                Ok(CompactionJobOutput::Meta((
                    seg_id,
                    new_gen,
                    wrote.map(|(seg, w)| (Arc::new(seg), w)),
                )))
            }
            CompactionJob::Data((seg_id, new_gen, entries)) => {
                let start = (seg_id as usize) * SEGMENT_TASKS;
                let slots = num_slots_total.saturating_sub(start).min(SEGMENT_TASKS);
                let upd = SegmentUpdates::from_entries(slots, entries);
                let old = cur_snap
                    .base
                    .data_segments
                    .get(seg_id as usize)
                    .and_then(|o| o.as_deref());
                let wrote = write_segment(
                    &db.dir,
                    seg_id,
                    new_gen,
                    SegmentKind::Data,
                    slots,
                    old,
                    &upd,
                    delta_reader,
                    parallel_blocks,
                )?;
                drop(upd);
                Ok(CompactionJobOutput::Data((
                    seg_id,
                    new_gen,
                    wrote.map(|(seg, w)| (Arc::new(seg), w)),
                )))
            }
            CompactionJob::Ht(shard, new_gen) => {
                let old = cur_snap.base.ht_shards[shard].as_deref();
                let (ht, written) = write_ht_shard(
                    &db.dir,
                    shard,
                    new_gen,
                    old,
                    &ht_adds[shard],
                    &ht_deletes[shard],
                )?;
                Ok(CompactionJobOutput::Ht(
                    shard,
                    new_gen,
                    Arc::new(ht),
                    written,
                ))
            }
        });

    let mut next_meta_segs = cur_snap.base.meta_segments.clone();
    if next_meta_segs.len() < num_segments {
        next_meta_segs.resize(num_segments, None);
    }
    let mut next_data_segs = cur_snap.base.data_segments.clone();
    if next_data_segs.len() < num_segments {
        next_data_segs.resize(num_segments, None);
    }
    let mut next_ht_shards = cur_snap.base.ht_shards.clone();

    let mut bytes_written = 0u64;
    let mut bytes_deleted = 0u64;
    let mut obsolete_segs: Vec<Arc<SegmentFile>> = Vec::new();
    let mut obsolete_hts: Vec<Arc<HashTableShard>> = Vec::new();
    let mut dropped_empty_segs = 0usize;

    for output in job_results? {
        match output {
            CompactionJobOutput::Meta(res) => apply_segment_result(
                res,
                &mut next_meta_segs,
                &mut next_manifest.meta_seg_gens,
                &mut obsolete_segs,
                &mut bytes_written,
                &mut bytes_deleted,
                &mut dropped_empty_segs,
            ),
            CompactionJobOutput::Data(res) => apply_segment_result(
                res,
                &mut next_data_segs,
                &mut next_manifest.data_seg_gens,
                &mut obsolete_segs,
                &mut bytes_written,
                &mut bytes_deleted,
                &mut dropped_empty_segs,
            ),
            CompactionJobOutput::Ht(shard, new_gen, new_ht, written) => {
                bytes_written += written;
                if let Some(old) = next_ht_shards[shard].replace(new_ht) {
                    bytes_deleted += old.file_bytes();
                    obsolete_hts.push(old);
                }
                next_manifest.ht_gens[shard] = new_gen;
            }
        }
    }

    let rotate_delta = !cur_snap.delta.is_empty()
        || !plan.carry_entries.is_empty()
        || !plan.carry_deleted_hashes.is_empty();
    let old_delta_reader = if rotate_delta {
        next_manifest.delta_gen = next_manifest.delta_gen.wrapping_add(1).max(1);
        bytes_deleted += cur_snap.delta.file_bytes;
        cur_snap.delta.reader.clone()
    } else {
        None
    };

    let (next_delta, carried_bytes) = write_carried_delta(
        &db.dir,
        next_manifest.delta_gen,
        new_next_id,
        delta_reader,
        plan.carry_entries,
        plan.carry_deleted_hashes,
    )?;
    bytes_written += carried_bytes;

    bytes_written += next_manifest.write_atomic(&db.dir)?;
    *db.manifest.lock() = next_manifest;

    db.snapshot.store(Arc::new(DbSnapshot {
        base: Arc::new(BaseState {
            meta_segments: next_meta_segs,
            data_segments: next_data_segs,
            ht_shards: next_ht_shards,
        }),
        delta: Arc::new(next_delta),
    }));

    for seg in obsolete_segs {
        seg.mark_delete_on_drop();
    }
    for ht in obsolete_hts {
        ht.mark_delete_on_drop();
    }
    if let Some(dr) = old_delta_reader {
        dr.mark_delete_on_drop();
    }
    drop(cur_snap);

    if log_enabled() {
        eprintln!(
            "[turbo-tasks-backend] segmented persist: mode=segment_compact slots={} incoming={} \
             meta_segs={}/{} data_segs={}/{} ht_shards={}/{} dropped_empty={} carried={} \
             carried_mib={:.2} written_mib={:.2} deleted_mib={:.2} elapsed={:?}",
            num_slots_total,
            plan.incoming_count,
            meta_jobs_count,
            num_segments,
            data_jobs_count,
            num_segments,
            ht_jobs_count,
            HT_SHARDS,
            dropped_empty_segs,
            carried_count,
            carried_bytes as f64 / 1048576.0,
            bytes_written as f64 / 1048576.0,
            bytes_deleted as f64 / 1048576.0,
            persist_started.elapsed(),
        );
    }

    Ok(CommitStats {
        bytes_written,
        bytes_deleted,
    })
}
