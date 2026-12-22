//! Segmented `TaskId` persistent cache database (`SegmentedDatabase`).
//!
//! Layout inside the versioned cache directory:
//! - `manifest`: atomic CRC-checked manifest referencing active generations of:
//!   - `seg-{seg:04x}-{gen:08x}.{meta,data}`: fixed 262,144-task segments with 32-task compressed
//!     blocks, bitmap-ranked sparse block indexes, standalone `> 4 KiB` spilled blobs, and
//!     per-block/per-blob CRC32.
//!   - `ht-{shard:02x}-{gen:08x}.bin`: 16-way sharded open-addressed 8 B/entry `TaskCache` hash
//!     tables packing `(33-bit tag << 31) | (31-bit TaskId)`.
//!   - `delta-{gen:08x}.log`: framed append-only delta log for fast incremental snapshots.
//!
//! All file reads use positional `pread` (`read_exact_at` / `seek_read`) with byte-bounded
//! `quick_cache` block caches (`64 MiB` meta, `256 MiB` data)—zero `unsafe` code, `SIGBUS`-free,
//! and Windows-safe.

mod compaction;
mod compression;
mod delta;
mod hash_table;
mod io;
mod segment;
#[cfg(test)]
mod tests;

use std::{
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
    },
    time::{Duration, Instant, SystemTime},
};

use anyhow::{Result, anyhow};
use bincode::{Decode, Encode};
use parking_lot::{Mutex, RwLock};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use smallvec::SmallVec;
use turbo_bincode::{turbo_bincode_decode, turbo_bincode_encode};
use turbo_persistence::{CacheFileUnreadable, CommitStats};
use turbo_tasks::{
    TaskId,
    message_queue::{TimingEvent, TraceEvent},
    parallel, try_turbo_tasks,
};
use turbo_tasks_malloc::TurboMalloc;

use crate::{
    BackingStorageOptions,
    backend::{SpecificTaskDataCategory, TtlCounter, storage_schema::TaskStorage},
    backing_storage::{
        PersistenceDatabase, SnapshotItem, SnapshotMeta, SnapshotShard, TaskTypeHash,
    },
    database::segmented::{
        compression::crc32,
        delta::{
            DFLAG_DELETED, DFLAG_HAS_DATA, DFLAG_HAS_HASH, DFLAG_HAS_META, DFLAG_REPLACED,
            DeltaLookup, DeltaState, DeltaTaskLoc, PendingItem, PendingPayload, delta_file_name,
            prepare_delta_append, write_delta_append,
        },
        hash_table::{HT_SHARDS, HashTableShard, ht_file_name, ht_shard_index},
        io::{FileReader, read_u32_le, read_u64_le, sync_dir},
        segment::{
            BLOCK_TASKS, BlockCache, DATA_BLOCK_CACHE_BYTES, META_BLOCK_CACHE_BYTES, SegmentFile,
            SegmentKind, new_block_cache, segment_file_name, task_id_to_seg,
        },
    },
};

const MANIFEST_MAGIC: u64 = u64::from_le_bytes(*b"TTMNF001");
const MANIFEST_FILE: &str = "manifest";

/// Compact dirty segments once delta file grows past this size or accumulates too much dead space.
const DELTA_COMPACT_FILE_BYTES: u64 = 192 * 1024 * 1024;
pub(crate) const DELTA_COMPACT_DEAD_BYTES: u64 = 96 * 1024 * 1024;
const DELTA_COMPACT_MAX_RECORDS: u32 = 16;

/// Per-segment selective compaction thresholds: cold segments below these thresholds have their
/// tiny delta entries carried forward into the fresh delta generation instead of rewriting the
/// whole segment file.
pub(crate) const SEG_COMPACT_MIN_DIRTY_BYTES: u64 = 4 * 1024 * 1024;
pub(crate) const SEG_COMPACT_MIN_DIRTY_TASKS: usize = 4_096;

pub(crate) fn log_enabled() -> bool {
    static ENABLED: std::sync::LazyLock<bool> =
        std::sync::LazyLock::new(|| std::env::var_os("TURBO_PERSISTENCE_SEGMENTED_LOG").is_some());
    *ENABLED
}

#[derive(Clone, Encode, Decode)]
pub(crate) struct Manifest {
    magic: u64,
    pub(crate) next_free_task_id: u32,
    pub(crate) delta_gen: u32,
    pub(crate) gc_roots: Vec<(TaskId, TtlCounter)>,
    pub(crate) meta_seg_gens: Vec<u32>,
    pub(crate) data_seg_gens: Vec<u32>,
    pub(crate) ht_gens: [u32; HT_SHARDS],
}

impl Default for Manifest {
    fn default() -> Self {
        Self {
            magic: MANIFEST_MAGIC,
            next_free_task_id: 1,
            delta_gen: 1,
            gc_roots: Vec::new(),
            meta_seg_gens: Vec::new(),
            data_seg_gens: Vec::new(),
            ht_gens: [0; HT_SHARDS],
        }
    }
}

impl Manifest {
    fn read_from(dir: &Path) -> Result<Option<Self>> {
        let path = dir.join(MANIFEST_FILE);
        if !path.exists() {
            return Ok(None);
        }
        let bytes = fs::read(&path)
            .map_err(|e| anyhow::Error::new(CacheFileUnreadable::new(MANIFEST_FILE, e.into())))?;
        if bytes.len() < 16 {
            return Err(anyhow::Error::new(CacheFileUnreadable::new(
                MANIFEST_FILE,
                anyhow!("manifest truncated ({} bytes)", bytes.len()),
            )));
        }
        let magic = read_u64_le(&bytes, 0);
        let expected_crc = read_u32_le(&bytes, 8);
        let payload_len = read_u32_le(&bytes, 12) as usize;
        if magic != MANIFEST_MAGIC || 16 + payload_len != bytes.len() {
            return Err(anyhow::Error::new(CacheFileUnreadable::new(
                MANIFEST_FILE,
                anyhow!("invalid manifest header"),
            )));
        }
        let payload = &bytes[16..];
        let actual_crc = crc32(payload);
        if actual_crc != expected_crc {
            return Err(anyhow::Error::new(CacheFileUnreadable::new(
                MANIFEST_FILE,
                anyhow!("manifest CRC mismatch: expected {expected_crc:#x}, got {actual_crc:#x}"),
            )));
        }
        let manifest: Manifest = turbo_bincode_decode(payload)
            .map_err(|e| anyhow::Error::new(CacheFileUnreadable::new(MANIFEST_FILE, e.into())))?;
        if manifest.magic != MANIFEST_MAGIC {
            return Err(anyhow::Error::new(CacheFileUnreadable::new(
                MANIFEST_FILE,
                anyhow!("invalid manifest payload magic"),
            )));
        }
        Ok(Some(manifest))
    }

    pub(crate) fn write_atomic(&self, dir: &Path) -> Result<u64> {
        let payload = turbo_bincode_encode(self)?;
        let checksum = crc32(&payload);
        let tmp_path = dir.join("manifest.tmp");
        let final_path = dir.join(MANIFEST_FILE);
        {
            let mut f = File::create(&tmp_path)?;
            f.write_all(&MANIFEST_MAGIC.to_le_bytes())?;
            f.write_all(&checksum.to_le_bytes())?;
            f.write_all(&(payload.len() as u32).to_le_bytes())?;
            f.write_all(&payload)?;
            f.sync_data()?;
        }
        fs::rename(&tmp_path, &final_path)?;
        sync_dir(dir)?;
        Ok(16 + payload.len() as u64)
    }

    fn has_segments(&self) -> bool {
        self.meta_seg_gens.iter().any(|&g| g != 0) || self.data_seg_gens.iter().any(|&g| g != 0)
    }

    fn live_file_names(&self) -> FxHashSet<String> {
        let mut names = FxHashSet::default();
        names.insert(MANIFEST_FILE.to_string());
        names.insert(delta_file_name(self.delta_gen));
        for (seg_id, &generation) in self.meta_seg_gens.iter().enumerate() {
            if generation != 0 {
                names.insert(segment_file_name(
                    seg_id as u32,
                    generation,
                    SegmentKind::Meta,
                ));
            }
        }
        for (seg_id, &generation) in self.data_seg_gens.iter().enumerate() {
            if generation != 0 {
                names.insert(segment_file_name(
                    seg_id as u32,
                    generation,
                    SegmentKind::Data,
                ));
            }
        }
        for (shard, &generation) in self.ht_gens.iter().enumerate() {
            if generation != 0 {
                names.insert(ht_file_name(shard, generation));
            }
        }
        names
    }
}

pub(crate) struct BaseState {
    pub(crate) meta_segments: Vec<Option<Arc<SegmentFile>>>,
    pub(crate) data_segments: Vec<Option<Arc<SegmentFile>>>,
    pub(crate) ht_shards: [Option<Arc<HashTableShard>>; HT_SHARDS],
}

impl BaseState {
    fn empty() -> Self {
        Self {
            meta_segments: Vec::new(),
            data_segments: Vec::new(),
            ht_shards: std::array::from_fn(|_| None),
        }
    }

    fn segments(&self, category: SpecificTaskDataCategory) -> &[Option<Arc<SegmentFile>>] {
        match category {
            SpecificTaskDataCategory::Meta => &self.meta_segments,
            SpecificTaskDataCategory::Data => &self.data_segments,
        }
    }

    fn is_empty(&self) -> bool {
        self.meta_segments.iter().all(Option::is_none)
            && self.data_segments.iter().all(Option::is_none)
            && self.ht_shards.iter().all(Option::is_none)
    }
}

pub(crate) struct DbSnapshot {
    pub(crate) base: Arc<BaseState>,
    pub(crate) delta: Arc<DeltaState>,
}

static NEXT_READER_SHARD: AtomicUsize = AtomicUsize::new(0);
thread_local! {
    static THREAD_READER_SHARD: usize = NEXT_READER_SHARD.fetch_add(1, Ordering::Relaxed) & 63;
}

#[repr(align(128))]
struct SnapshotLockShard(RwLock<Arc<DbSnapshot>>);

pub(crate) struct ShardedSnapshot {
    shards: Box<[SnapshotLockShard]>,
}

impl ShardedSnapshot {
    fn new(initial: Arc<DbSnapshot>) -> Self {
        let shards = (0..64)
            .map(|_| SnapshotLockShard(RwLock::new(initial.clone())))
            .collect::<Vec<_>>()
            .into_boxed_slice();
        Self { shards }
    }

    #[inline]
    pub(crate) fn load(&self) -> Arc<DbSnapshot> {
        let idx = THREAD_READER_SHARD.with(|&i| i);
        self.shards[idx].0.read().clone()
    }

    pub(crate) fn store(&self, next: Arc<DbSnapshot>) {
        for s in self.shards.iter() {
            *s.0.write() = next.clone();
        }
    }
}

pub struct SegmentedDatabase {
    pub(crate) dir: PathBuf,
    options: BackingStorageOptions,
    is_fresh: bool,
    writes_prevented: AtomicBool,
    unrecoverable_write_error: AtomicBool,
    write_lock: Mutex<()>,
    pub(crate) manifest: Mutex<Manifest>,
    next_free_task_id: AtomicU32,
    gc_roots: RwLock<Vec<(TaskId, TtlCounter)>>,
    pub(crate) snapshot: ShardedSnapshot,
    meta_cache: BlockCache,
    data_cache: BlockCache,
}

impl SegmentedDatabase {
    pub fn new(versioned_path: PathBuf, options: BackingStorageOptions) -> Result<Self> {
        let open_started = Instant::now();
        fs::create_dir_all(&versioned_path)?;

        let (manifest, is_fresh, base) = match Manifest::read_from(&versioned_path)? {
            Some(manifest) => {
                // Sweep any leftover files from interrupted compactions / previous generations.
                let live = manifest.live_file_names();
                if let Ok(entries) = fs::read_dir(&versioned_path) {
                    for entry in entries.flatten() {
                        let name = entry.file_name().to_string_lossy().into_owned();
                        if !live.contains(&name)
                            && (name.starts_with("seg-")
                                || name.starts_with("ht-")
                                || name.starts_with("delta-")
                                || name.ends_with(".tmp"))
                        {
                            let _ = fs::remove_file(entry.path());
                        }
                    }
                }

                let meta_segments: Result<Vec<Option<Arc<SegmentFile>>>> = manifest
                    .meta_seg_gens
                    .iter()
                    .enumerate()
                    .map(|(seg_id, &generation)| {
                        if generation == 0 {
                            Ok(None)
                        } else {
                            SegmentFile::open(
                                &versioned_path,
                                seg_id as u32,
                                generation,
                                SegmentKind::Meta,
                            )
                            .map(|s| Some(Arc::new(s)))
                        }
                    })
                    .collect();
                let data_segments: Result<Vec<Option<Arc<SegmentFile>>>> = manifest
                    .data_seg_gens
                    .iter()
                    .enumerate()
                    .map(|(seg_id, &generation)| {
                        if generation == 0 {
                            Ok(None)
                        } else {
                            SegmentFile::open(
                                &versioned_path,
                                seg_id as u32,
                                generation,
                                SegmentKind::Data,
                            )
                            .map(|s| Some(Arc::new(s)))
                        }
                    })
                    .collect();
                let mut ht_shards: [Option<Arc<HashTableShard>>; HT_SHARDS] =
                    std::array::from_fn(|_| None);
                for (shard, &generation) in manifest.ht_gens.iter().enumerate() {
                    if generation != 0 {
                        ht_shards[shard] = Some(Arc::new(HashTableShard::open(
                            &versioned_path,
                            shard,
                            generation,
                        )?));
                    }
                }

                let base = BaseState {
                    meta_segments: meta_segments?,
                    data_segments: data_segments?,
                    ht_shards,
                };
                let fresh = !manifest.has_segments();
                (manifest, fresh, base)
            }
            None => (Manifest::default(), true, BaseState::empty()),
        };

        let mut next_id = manifest.next_free_task_id.max(1);
        let mut gc_roots = manifest.gc_roots.clone();
        let delta = DeltaState::open(
            &versioned_path,
            manifest.delta_gen,
            &mut next_id,
            &mut gc_roots,
        )?;

        let delta_tasks = delta.locs.len();
        let delta_mib = delta.file_bytes as f64 / 1048576.0;
        let seg_count = base.data_segments.iter().filter(|s| s.is_some()).count();

        let snap = Arc::new(DbSnapshot {
            base: Arc::new(base),
            delta: Arc::new(delta),
        });

        let db = Self {
            dir: versioned_path.clone(),
            options,
            is_fresh,
            writes_prevented: AtomicBool::new(false),
            unrecoverable_write_error: AtomicBool::new(false),
            write_lock: Mutex::new(()),
            manifest: Mutex::new(manifest),
            next_free_task_id: AtomicU32::new(next_id),
            gc_roots: RwLock::new(gc_roots),
            snapshot: ShardedSnapshot::new(snap),
            meta_cache: new_block_cache(META_BLOCK_CACHE_BYTES),
            data_cache: new_block_cache(DATA_BLOCK_CACHE_BYTES),
        };

        if log_enabled() {
            eprintln!(
                "[turbo-tasks-backend] segmented persistence active: dir={} fresh={} next_id={} \
                 segments={} delta_mib={:.2} delta_tasks={} open={:?}",
                versioned_path.display(),
                is_fresh,
                next_id,
                seg_count,
                delta_mib,
                delta_tasks,
                open_started.elapsed(),
            );
        }

        Ok(db)
    }

    #[inline]
    fn cache_for(&self, category: SpecificTaskDataCategory) -> &BlockCache {
        match category {
            SpecificTaskDataCategory::Meta => &self.meta_cache,
            SpecificTaskDataCategory::Data => &self.data_cache,
        }
    }

    pub fn is_empty(&self) -> bool {
        let snap = self.snapshot.load();
        snap.base.is_empty() && snap.delta.is_empty()
    }

    pub fn next_free_task_id(&self) -> Result<TaskId> {
        Ok(TaskId::try_from(
            self.next_free_task_id.load(Ordering::Acquire).max(1),
        )?)
    }

    pub fn roots(&self) -> Result<Vec<(TaskId, TtlCounter)>> {
        Ok(self.gc_roots.read().clone())
    }

    pub fn lookup_hash_candidates(&self, hash: u64) -> Result<SmallVec<[TaskId; 1]>> {
        let snap = self.snapshot.load();
        let mut out = SmallVec::new();
        let has_deltas = !snap.delta.locs.is_empty();

        if has_deltas && let Some(bucket) = snap.delta.by_hash.get(&hash) {
            for &tid in bucket.iter() {
                if let Some(&loc) = snap.delta.locs.get(&tid)
                    && (loc.flags & DFLAG_DELETED) == 0
                    && (loc.flags & DFLAG_HAS_HASH) != 0
                    && loc.task_hash == hash
                {
                    out.push(tid);
                }
            }
        }

        let shard = ht_shard_index(hash);
        if let Some(ref ht) = snap.base.ht_shards[shard] {
            for tid in ht.lookup_candidates(hash)? {
                if has_deltas
                    && let Some(&loc) = snap.delta.locs.get(&tid)
                    && ((loc.flags & (DFLAG_DELETED | DFLAG_REPLACED)) != 0
                        || ((loc.flags & DFLAG_HAS_HASH) != 0 && loc.task_hash != hash))
                {
                    continue;
                }
                if !out.contains(&tid) {
                    out.push(tid);
                }
            }
        }
        Ok(out)
    }

    pub fn lookup_data(
        &self,
        task_id: TaskId,
        category: SpecificTaskDataCategory,
    ) -> Result<Option<TaskStorage>> {
        let snap = self.snapshot.load();
        if !snap.delta.locs.is_empty()
            && let Some(&loc) = snap.delta.locs.get(&task_id)
        {
            match snap.delta.lookup_category(loc, category)? {
                DeltaLookup::Found(s) => return Ok(Some(s)),
                DeltaLookup::Deleted => return Ok(None),
                DeltaLookup::Fallthrough => {}
            }
        }

        let raw_id = *task_id;
        if raw_id == 0 {
            return Ok(None);
        }
        let (seg_id, local_idx) = task_id_to_seg(raw_id);
        let Some(Some(seg)) = snap.base.segments(category).get(seg_id as usize) else {
            return Ok(None);
        };
        seg.lookup_slot_decoded(local_idx, category, self.cache_for(category))
    }

    pub fn batch_lookup_data(
        &self,
        task_ids: &[TaskId],
        category: SpecificTaskDataCategory,
        on_result: impl Fn(usize, Option<TaskStorage>) -> Result<()> + Sync,
    ) -> Result<()> {
        if task_ids.is_empty() {
            return Ok(());
        }
        if task_ids.len() == 1 {
            let res = self.lookup_data(task_ids[0], category)?;
            return on_result(0, res);
        }

        let snap = self.snapshot.load();
        let has_deltas = !snap.delta.locs.is_empty();
        let segs = snap.base.segments(category);
        let cache = self.cache_for(category);

        let mut delta_items: Vec<(usize, DeltaTaskLoc)> = Vec::new();
        let mut missing_indices: Vec<usize> = Vec::new();
        // Grouped by `(seg_id, block_idx)` so each 32-task block is looked up once per batch.
        type BlockItems = SmallVec<[(usize, usize); 4]>;
        let mut block_groups: FxHashMap<(u32, usize), BlockItems> = FxHashMap::default();

        for (index, &tid) in task_ids.iter().enumerate() {
            if has_deltas && let Some(&loc) = snap.delta.locs.get(&tid) {
                if (loc.flags & DFLAG_DELETED) != 0 {
                    missing_indices.push(index);
                    continue;
                }
                let has_cat = match category {
                    SpecificTaskDataCategory::Meta => (loc.flags & DFLAG_HAS_META) != 0,
                    SpecificTaskDataCategory::Data => (loc.flags & DFLAG_HAS_DATA) != 0,
                };
                if has_cat {
                    delta_items.push((index, loc));
                    continue;
                }
                if (loc.flags & DFLAG_REPLACED) != 0 {
                    missing_indices.push(index);
                    continue;
                }
            }

            let raw_id = *tid;
            if raw_id == 0 {
                missing_indices.push(index);
                continue;
            }
            let (seg_id, local_idx) = task_id_to_seg(raw_id);
            match segs.get(seg_id as usize) {
                Some(Some(seg)) if local_idx < seg.num_slots => {
                    let block_idx = local_idx / BLOCK_TASKS;
                    let slot_in_block = local_idx % BLOCK_TASKS;
                    block_groups
                        .entry((seg_id, block_idx))
                        .or_default()
                        .push((index, slot_in_block));
                }
                _ => missing_indices.push(index),
            }
        }

        if !delta_items.is_empty() {
            let process_delta = |&(index, loc): &(usize, DeltaTaskLoc)| -> Result<()> {
                match snap.delta.lookup_category(loc, category)? {
                    DeltaLookup::Found(s) => on_result(index, Some(s)),
                    DeltaLookup::Deleted | DeltaLookup::Fallthrough => on_result(index, None),
                }
            };
            if delta_items.len() >= 16 {
                delta_items.par_iter().try_for_each(process_delta)?;
            } else {
                for item in &delta_items {
                    process_delta(item)?;
                }
            }
        }

        for index in missing_indices {
            on_result(index, None)?;
        }

        if !block_groups.is_empty() {
            type BlockGroup = ((u32, usize), SmallVec<[(usize, usize); 4]>);
            let groups: Vec<BlockGroup> = block_groups.into_iter().collect();
            let process_group = |&((seg_id, block_idx), ref items): &BlockGroup| -> Result<()> {
                let seg = segs[seg_id as usize].as_ref().unwrap();
                match seg.decompress_block_cached(block_idx, cache)? {
                    None => {
                        for &(index, _) in items {
                            on_result(index, None)?;
                        }
                    }
                    Some(block) => {
                        for &(index, slot_in_block) in items {
                            let decoded =
                                seg.decode_slot_from_block(&block, slot_in_block, category)?;
                            on_result(index, decoded)?;
                        }
                    }
                }
                Ok(())
            };
            if groups.len() >= 8 {
                groups.par_iter().try_for_each(process_group)?;
            } else {
                for g in &groups {
                    process_group(g)?;
                }
            }
        }

        Ok(())
    }

    pub fn save_snapshot<I>(
        &self,
        roots: Option<Vec<(TaskId, TtlCounter)>>,
        snapshots: Vec<I>,
    ) -> Result<SnapshotMeta>
    where
        I: IntoIterator<Item = SnapshotItem> + Send + Sync,
    {
        if self.writes_prevented.load(Ordering::Acquire) {
            return Ok(SnapshotMeta::default());
        }
        if self.unrecoverable_write_error.load(Ordering::Acquire) {
            return Err(anyhow!(
                "A previous write operation failed with an unrecoverable error; no further writes \
                 are possible"
            ));
        }
        let _write_guard = self.write_lock.lock();
        let persist_started = Instant::now();

        // In short-lived build sessions, `save_snapshot` runs during shutdown after compilation is
        // done: drop cached read blocks first so write buffers don't stack on top of them in RSS.
        if self.options.is_short_session {
            self.meta_cache.clear();
            self.data_cache.clear();
            TurboMalloc::collect(true);
        }

        let cur_snap = self.snapshot.load();
        let has_base = !cur_snap.base.is_empty();
        // Pre-compress all payloads inline when we expect a delta append, and always pre-compress
        // `> 4 KiB` large payloads inline so uncompressed buffers are freed per-task during drain.
        let likely_delta_append = has_base
            && cur_snap.delta.file_bytes < DELTA_COMPACT_FILE_BYTES
            && cur_snap.delta.records < DELTA_COMPACT_MAX_RECORDS;

        // Drain all snapshot shards in parallel (lazily encoding & compressing per task).
        let shard_results: Vec<(SnapshotMeta, Vec<PendingItem>)> =
            parallel::map_collect_owned(snapshots, |shard: I| {
                let mut items = Vec::new();
                let mut max_new_task_id = 0u32;
                let mut data_items = 0usize;
                let mut meta_items = 0usize;
                let mut task_cache_items = 0usize;
                for item in shard {
                    match item {
                        SnapshotItem::Put {
                            task_id,
                            meta,
                            data,
                            task_type_hash,
                            ..
                        } => {
                            let meta = meta.map(|m| {
                                meta_items += 1;
                                PendingPayload::from_raw(m, likely_delta_append)
                            });
                            let data = data.map(|d| {
                                data_items += 1;
                                PendingPayload::from_raw(d, likely_delta_append)
                            });
                            let hash_u64 = task_type_hash.map(|h| {
                                task_cache_items += 1;
                                u64::from_le_bytes(h)
                            });
                            max_new_task_id = max_new_task_id.max(*task_id);
                            items.push(PendingItem::Put {
                                task_id,
                                meta,
                                data,
                                task_type_hash: hash_u64,
                            });
                        }
                        SnapshotItem::Delete {
                            task_id,
                            task_type_hash,
                        } => {
                            items.push(PendingItem::Delete {
                                task_id,
                                task_type_hash: u64::from_le_bytes(task_type_hash),
                            });
                        }
                    }
                }
                (
                    SnapshotMeta {
                        data_items,
                        meta_items,
                        task_cache_items,
                        bytes_written: 0,
                        bytes_deleted: 0,
                        max_next_task_id: max_new_task_id,
                    },
                    items,
                )
            });

        let mut snapshot_meta = SnapshotMeta::default();
        let mut total_items = 0usize;
        let mut shard_vecs: Vec<Vec<PendingItem>> = Vec::with_capacity(shard_results.len());
        for (meta, items) in shard_results {
            snapshot_meta = snapshot_meta.merge(meta);
            total_items += items.len();
            if !items.is_empty() {
                shard_vecs.push(items);
            }
        }

        if total_items == 0 && roots.is_none() {
            return Ok(snapshot_meta);
        }

        let prev_next_id = self.next_free_task_id.load(Ordering::Acquire);
        let new_next_id = prev_next_id.max(snapshot_meta.max_next_task_id.saturating_add(1));
        let new_roots_vec = if let Some(ref r) = roots {
            r.clone()
        } else {
            self.gc_roots.read().clone()
        };

        let total_persistent = new_next_id.saturating_sub(1);

        // Estimate resulting delta size and dead bytes that appending would create so we trigger
        // selective segment compaction immediately instead of appending an oversized delta record
        // only to compact it on the next build.
        let mut incoming_delta_bytes = 0u64;
        let mut superseded_bytes = 0u64;
        let mut new_unique_delta = 0usize;
        if has_base {
            for shard in &shard_vecs {
                for item in shard {
                    let tid = item.task_id();
                    match item {
                        PendingItem::Delete { .. } => {
                            incoming_delta_bytes += 32;
                            if let Some(&loc) = cur_snap.delta.locs.get(&tid) {
                                superseded_bytes += loc.blob_bytes();
                            } else {
                                new_unique_delta += 1;
                            }
                        }
                        PendingItem::Put { meta, data, .. } => {
                            incoming_delta_bytes += 32
                                + meta.as_ref().map_or(0, PendingPayload::byte_len)
                                + data.as_ref().map_or(0, PendingPayload::byte_len);
                            if let Some(&loc) = cur_snap.delta.locs.get(&tid) {
                                if meta.is_some() {
                                    superseded_bytes += loc.meta_bytes();
                                }
                                if data.is_some() {
                                    superseded_bytes += loc.data_bytes();
                                }
                            } else {
                                new_unique_delta += 1;
                            }
                        }
                    }
                }
            }
        }

        let delta_bytes_after_append = cur_snap
            .delta
            .file_bytes
            .saturating_add(incoming_delta_bytes);
        let dead_after_append = cur_snap.delta.dead_bytes().saturating_add(superseded_bytes);
        let should_compact = !has_base
            || delta_bytes_after_append >= DELTA_COMPACT_FILE_BYTES
            || dead_after_append >= DELTA_COMPACT_DEAD_BYTES
            || cur_snap.delta.records >= DELTA_COMPACT_MAX_RECORDS
            || (total_persistent > 0
                && (cur_snap.delta.locs.len() + new_unique_delta) * 4
                    > (total_persistent as usize));

        let stats_res = if should_compact {
            self.compact_dirty_segments_locked(
                cur_snap,
                shard_vecs,
                new_next_id,
                &new_roots_vec,
                !has_base,
                persist_started,
            )
        } else {
            self.append_delta_locked(cur_snap, shard_vecs, new_next_id, roots, persist_started)
        };
        let stats = match stats_res {
            Ok(stats) => stats,
            Err(err) => {
                self.unrecoverable_write_error
                    .store(true, Ordering::Release);
                return Err(err);
            }
        };

        self.next_free_task_id.store(new_next_id, Ordering::Release);
        *self.gc_roots.write() = new_roots_vec;
        snapshot_meta.bytes_written = stats.bytes_written;
        snapshot_meta.bytes_deleted = stats.bytes_deleted;
        Ok(snapshot_meta)
    }

    fn append_delta_locked(
        &self,
        cur_snap: Arc<DbSnapshot>,
        shard_vecs: Vec<Vec<PendingItem>>,
        new_next_id: u32,
        roots_update: Option<Vec<(TaskId, TtlCounter)>>,
        persist_started: Instant,
    ) -> Result<CommitStats> {
        let mut items = Vec::new();
        for mut v in shard_vecs {
            items.append(&mut v);
        }
        let dirty_count = items.len();
        let delta_gen = cur_snap.delta.generation;

        let mut prepared = prepare_delta_append(items, new_next_id, roots_update)?;
        let encode_elapsed = persist_started.elapsed();
        let write_started = Instant::now();
        let (record_start_off, bytes_written) =
            write_delta_append(&self.dir, delta_gen, &prepared)?;
        // Release compressed payload buffers immediately after flushing to disk.
        prepared.mblobs.clear();
        prepared.mblobs.shrink_to_fit();
        prepared.dblobs.clear();
        prepared.dblobs.shrink_to_fit();

        let delta_path = self.dir.join(delta_file_name(delta_gen));
        let new_reader = Arc::new(FileReader::open(&delta_path)?);
        let meta_base_abs = record_start_off + 12 + 12 + prepared.idx_bytes.len() as u64;
        let data_base_abs = meta_base_abs + prepared.meta_blobs_len;

        let mut next_delta = DeltaState {
            generation: delta_gen,
            reader: Some(new_reader),
            locs: cur_snap.delta.locs.clone(),
            by_hash: cur_snap.delta.by_hash.clone(),
            deleted_hashes: cur_snap.delta.deleted_hashes.clone(),
            records: cur_snap.delta.records + 1,
            file_bytes: record_start_off + bytes_written,
            live_bytes: cur_snap.delta.live_bytes,
        };
        for (h, tid) in prepared.deleted_hashes {
            next_delta.deleted_hashes.insert((h, tid));
        }
        for e in prepared.entries {
            next_delta.apply_entry(
                e.task_id,
                e.flags,
                e.task_hash,
                e.meta.map(|(off, lr)| (meta_base_abs + off, lr)),
                e.data.map(|(off, lr)| (data_base_abs + off, lr)),
            );
        }

        let delta_mib = next_delta.file_bytes as f64 / 1048576.0;
        let records = next_delta.records;
        self.snapshot.store(Arc::new(DbSnapshot {
            base: cur_snap.base.clone(),
            delta: Arc::new(next_delta),
        }));

        if log_enabled() {
            eprintln!(
                "[turbo-tasks-backend] segmented persist: mode=delta_append dirty={} records={} \
                 written_mib={:.2} delta_mib={:.2} encode={:?} write={:?}",
                dirty_count,
                records,
                bytes_written as f64 / 1048576.0,
                delta_mib,
                encode_elapsed,
                write_started.elapsed(),
            );
        }

        Ok(CommitStats {
            bytes_written,
            bytes_deleted: 0,
        })
    }

    /// Selectively compacts dirty segments touched by `cur_snap.delta` + `shard_vecs`.
    ///
    /// When `force_all` is false (normal delta-triggered compaction), only segments exceeding the
    /// per-segment churn threshold (or brand-new segments) are rewritten; cold segments with a
    /// handful of updates carry their compact delta entries forward into the fresh delta file
    /// without rewriting untouched segment files. Empty segments (0 live blocks after GC) are
    /// dropped from the manifest and unlinked.
    fn compact_dirty_segments_locked(
        &self,
        cur_snap: Arc<DbSnapshot>,
        shard_vecs: Vec<Vec<PendingItem>>,
        new_next_id: u32,
        gc_roots: &[(TaskId, TtlCounter)],
        force_all: bool,
        persist_started: Instant,
    ) -> Result<CommitStats> {
        compaction::compact_dirty_segments(
            self,
            cur_snap,
            shard_vecs,
            new_next_id,
            gc_roots,
            force_all,
            persist_started,
        )
    }

    pub fn compact(&self) -> Result<Option<CommitStats>> {
        if self.options.is_short_session || self.writes_prevented.load(Ordering::Acquire) {
            return Ok(None);
        }
        let start = Instant::now();
        let wall_start = SystemTime::now();
        let stats = self.force_compact()?;
        if let Some(stats) = stats
            && let Some(turbo_tasks) = try_turbo_tasks()
        {
            let elapsed = start.elapsed();
            if elapsed > Duration::from_secs(10) {
                turbo_tasks.send_compilation_event(Arc::new(TimingEvent::new(
                    "Finished filesystem cache database compaction".to_string(),
                    elapsed,
                )));
            }
            turbo_tasks.send_compilation_event(Arc::new(TraceEvent::new_with_duration(
                "turbopack-compaction",
                wall_start,
                elapsed,
                serde_json::json!([
                    ["bytes_written", stats.bytes_written],
                    ["bytes_deleted", stats.bytes_deleted],
                ]),
            )));
        }
        Ok(stats)
    }

    pub fn force_compact(&self) -> Result<Option<CommitStats>> {
        if self.writes_prevented.load(Ordering::Acquire) {
            return Ok(None);
        }
        if self.unrecoverable_write_error.load(Ordering::Acquire) {
            return Err(anyhow!(
                "A previous write operation failed with an unrecoverable error; no further writes \
                 are possible"
            ));
        }
        let _write_guard = self.write_lock.lock();
        let cur_snap = self.snapshot.load();
        if cur_snap.delta.is_empty() {
            return Ok(None);
        }
        let next_id = self.next_free_task_id.load(Ordering::Acquire);
        let roots = self.gc_roots.read().clone();
        let stats = match self.compact_dirty_segments_locked(
            cur_snap,
            Vec::new(),
            next_id,
            &roots,
            true,
            Instant::now(),
        ) {
            Ok(stats) => stats,
            Err(err) => {
                self.unrecoverable_write_error
                    .store(true, Ordering::Release);
                return Err(err);
            }
        };
        Ok(Some(stats))
    }

    pub fn prevent_writes(&self) {
        self.writes_prevented.store(true, Ordering::Release);
    }

    pub fn has_unrecoverable_write_error(&self) -> bool {
        self.unrecoverable_write_error.load(Ordering::Acquire)
    }

    pub fn shutdown(&self) {
        if !self.is_fresh
            && !self.options.skip_compaction
            && self.options.is_ci
            && let Err(err) = self.force_compact()
        {
            eprintln!("WARNING: Compacting the segmented persistence database failed {err}");
        }
    }
}

impl PersistenceDatabase for SegmentedDatabase {
    fn is_empty(&self) -> bool {
        SegmentedDatabase::is_empty(self)
    }

    fn next_free_task_id(&self) -> Result<TaskId> {
        SegmentedDatabase::next_free_task_id(self)
    }

    fn roots(&self) -> Result<Vec<(TaskId, TtlCounter)>> {
        SegmentedDatabase::roots(self)
    }

    fn save_snapshot(
        &self,
        roots: Option<Vec<(TaskId, TtlCounter)>>,
        snapshots: Vec<SnapshotShard<'_>>,
    ) -> Result<SnapshotMeta> {
        SegmentedDatabase::save_snapshot(self, roots, snapshots)
    }

    fn lookup_hash_candidates(&self, hash: TaskTypeHash) -> Result<SmallVec<[TaskId; 1]>> {
        SegmentedDatabase::lookup_hash_candidates(self, u64::from_le_bytes(hash))
    }

    fn lookup_data(
        &self,
        task_id: TaskId,
        category: SpecificTaskDataCategory,
    ) -> Result<Option<TaskStorage>> {
        SegmentedDatabase::lookup_data(self, task_id, category)
    }

    fn batch_lookup_data(
        &self,
        task_ids: &[TaskId],
        category: SpecificTaskDataCategory,
        on_result: &(dyn Fn(usize, Option<TaskStorage>) -> Result<()> + Sync),
    ) -> Result<()> {
        SegmentedDatabase::batch_lookup_data(self, task_ids, category, on_result)
    }

    fn compact(&self) -> Result<Option<CommitStats>> {
        SegmentedDatabase::compact(self)
    }

    fn shutdown(&self) {
        SegmentedDatabase::shutdown(self)
    }

    fn prevent_writes(&self) {
        SegmentedDatabase::prevent_writes(self)
    }

    fn has_unrecoverable_write_error(&self) -> bool {
        SegmentedDatabase::has_unrecoverable_write_error(self)
    }

    #[cfg(test)]
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
}
