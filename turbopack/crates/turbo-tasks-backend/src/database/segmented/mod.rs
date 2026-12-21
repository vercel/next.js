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

mod compression;
mod delta;
mod hash_table;
mod io;
mod segment;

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
            CarryBlob, CarryDeltaEntry, DFLAG_DELETED, DFLAG_HAS_DATA, DFLAG_HAS_HASH,
            DFLAG_HAS_META, DFLAG_REPLACED, DeltaLookup, DeltaState, DeltaTaskLoc, PendingItem,
            PendingPayload, delta_file_name, payload_to_compressed, prepare_delta_append,
            write_carried_delta, write_delta_append,
        },
        hash_table::{HT_SHARDS, HashTableShard, ht_file_name, ht_shard_index, write_ht_shard},
        io::{FileReader, read_u32_le, read_u64_le, sync_dir},
        segment::{
            BLOCK_TASKS, BlockCache, DATA_BLOCK_CACHE_BYTES, META_BLOCK_CACHE_BYTES, SEGMENT_TASKS,
            SegmentFile, SegmentKind, SegmentSlotUpdate, SegmentUpdates, new_block_cache,
            segment_file_name, task_id_to_seg, write_segment,
        },
    },
};

const MANIFEST_MAGIC: u64 = u64::from_le_bytes(*b"TTMNF001");
const MANIFEST_FILE: &str = "manifest";

/// Compact dirty segments once delta file grows past this size or accumulates too much dead space.
const DELTA_COMPACT_FILE_BYTES: u64 = 192 * 1024 * 1024;
const DELTA_COMPACT_DEAD_BYTES: u64 = 96 * 1024 * 1024;
const DELTA_COMPACT_MAX_RECORDS: u32 = 16;

/// Per-segment selective compaction thresholds: cold segments below these thresholds have their
/// tiny delta entries carried forward into the fresh delta generation instead of rewriting the
/// whole segment file.
const SEG_COMPACT_MIN_DIRTY_BYTES: u64 = 4 * 1024 * 1024;
const SEG_COMPACT_MIN_DIRTY_TASKS: usize = 4_096;

fn log_enabled() -> bool {
    static ENABLED: std::sync::LazyLock<bool> =
        std::sync::LazyLock::new(|| std::env::var_os("TURBO_PERSISTENCE_SEGMENTED_LOG").is_some());
    *ENABLED
}

#[derive(Clone, Encode, Decode)]
struct Manifest {
    magic: u64,
    next_free_task_id: u32,
    delta_gen: u32,
    gc_roots: Vec<(TaskId, TtlCounter)>,
    meta_seg_gens: Vec<u32>,
    data_seg_gens: Vec<u32>,
    ht_gens: [u32; HT_SHARDS],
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

    fn write_atomic(&self, dir: &Path) -> Result<u64> {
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

struct BaseState {
    meta_segments: Vec<Option<Arc<SegmentFile>>>,
    data_segments: Vec<Option<Arc<SegmentFile>>>,
    ht_shards: [Option<Arc<HashTableShard>>; HT_SHARDS],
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

struct DbSnapshot {
    base: Arc<BaseState>,
    delta: Arc<DeltaState>,
}

static NEXT_READER_SHARD: AtomicUsize = AtomicUsize::new(0);
thread_local! {
    static THREAD_READER_SHARD: usize = NEXT_READER_SHARD.fetch_add(1, Ordering::Relaxed) & 63;
}

#[repr(align(128))]
struct SnapshotLockShard(RwLock<Arc<DbSnapshot>>);

struct ShardedSnapshot {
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
    fn load(&self) -> Arc<DbSnapshot> {
        let idx = THREAD_READER_SHARD.with(|&i| i);
        self.shards[idx].0.read().clone()
    }

    fn store(&self, next: Arc<DbSnapshot>) {
        for s in self.shards.iter() {
            *s.0.write() = next.clone();
        }
    }
}

pub struct SegmentedDatabase {
    dir: PathBuf,
    options: BackingStorageOptions,
    is_fresh: bool,
    writes_prevented: AtomicBool,
    unrecoverable_write_error: AtomicBool,
    write_lock: Mutex<()>,
    manifest: Mutex<Manifest>,
    next_free_task_id: AtomicU32,
    gc_roots: RwLock<Vec<(TaskId, TtlCounter)>>,
    snapshot: ShardedSnapshot,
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
        let num_slots_total = new_next_id.saturating_sub(1) as usize;
        let num_segments = num_slots_total.div_ceil(SEGMENT_TASKS);

        let mut meta_entries_by_seg: Vec<Vec<(u32, SegmentSlotUpdate)>> =
            (0..num_segments).map(|_| Vec::new()).collect();
        let mut data_entries_by_seg: Vec<Vec<(u32, SegmentSlotUpdate)>> =
            (0..num_segments).map(|_| Vec::new()).collect();
        let mut ht_adds_by_shard: [Vec<(u64, TaskId)>; HT_SHARDS] =
            std::array::from_fn(|_| Vec::new());
        let mut ht_deletes_by_shard: [FxHashSet<TaskId>; HT_SHARDS] =
            std::array::from_fn(|_| FxHashSet::default());
        let mut carry_entries: Vec<CarryDeltaEntry> = Vec::new();
        let mut carry_deleted_hashes: Vec<(u64, TaskId)> = Vec::new();

        let incoming_count: usize;

        if cur_snap.delta.is_empty() && force_all {
            // Fast parallel partitioning path (cold build & post-compaction full writes): zero
            // global HashMap allocations across millions of tasks.
            struct ShardPartition {
                count: usize,
                meta: Vec<Vec<(u32, SegmentSlotUpdate)>>,
                data: Vec<Vec<(u32, SegmentSlotUpdate)>>,
                ht_adds: [Vec<(u64, TaskId)>; HT_SHARDS],
                ht_deletes: [Vec<TaskId>; HT_SHARDS],
            }

            let partitions: Vec<ShardPartition> = shard_vecs
                .into_par_iter()
                .map(|shard| {
                    let count = shard.len();
                    let mut meta: Vec<Vec<(u32, SegmentSlotUpdate)>> =
                        (0..num_segments).map(|_| Vec::new()).collect();
                    let mut data: Vec<Vec<(u32, SegmentSlotUpdate)>> =
                        (0..num_segments).map(|_| Vec::new()).collect();
                    let mut ht_adds: [Vec<(u64, TaskId)>; HT_SHARDS] =
                        std::array::from_fn(|_| Vec::new());
                    let mut ht_deletes: [Vec<TaskId>; HT_SHARDS] =
                        std::array::from_fn(|_| Vec::new());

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
                })
                .collect();

            let mut total = 0usize;
            for mut p in partitions {
                total += p.count;
                for seg_idx in 0..num_segments {
                    if !p.meta[seg_idx].is_empty() {
                        meta_entries_by_seg[seg_idx].append(&mut p.meta[seg_idx]);
                    }
                    if !p.data[seg_idx].is_empty() {
                        data_entries_by_seg[seg_idx].append(&mut p.data[seg_idx]);
                    }
                }
                for s in 0..HT_SHARDS {
                    if !p.ht_adds[s].is_empty() {
                        ht_adds_by_shard[s].append(&mut p.ht_adds[s]);
                    }
                    for tid in p.ht_deletes[s].drain(..) {
                        ht_deletes_by_shard[s].insert(tid);
                    }
                }
            }
            incoming_count = total;
        } else {
            // Merge incoming items with existing delta state.
            let mut incoming_by_id: FxHashMap<TaskId, PendingItem> = FxHashMap::default();
            let mut total = 0usize;
            for shard in shard_vecs {
                for item in shard {
                    total += 1;
                    incoming_by_id.insert(item.task_id(), item);
                }
            }
            incoming_count = total;

            // Decide which segments to compact vs carry forward.
            let mut compact_seg = vec![force_all; num_segments];
            if !force_all {
                let mut seg_dirty_bytes = vec![0u64; num_segments];
                let mut seg_dirty_tasks = vec![0usize; num_segments];

                let payload_est_bytes = |p: &PendingPayload| -> u64 {
                    match p {
                        PendingPayload::Small(b) => b.len() as u64,
                        PendingPayload::Compressed { bytes, .. } => bytes.len() as u64,
                    }
                };

                for (&tid, &loc) in &cur_snap.delta.locs {
                    if incoming_by_id.contains_key(&tid) {
                        continue;
                    }
                    let raw_id = *tid;
                    if raw_id == 0 || (raw_id as usize) > num_slots_total {
                        continue;
                    }
                    let (seg_id, _) = task_id_to_seg(raw_id);
                    let s = seg_id as usize;
                    seg_dirty_tasks[s] += 1;
                    seg_dirty_bytes[s] += loc.blob_bytes();
                }
                for (&tid, item) in &incoming_by_id {
                    let raw_id = *tid;
                    if raw_id == 0 || (raw_id as usize) > num_slots_total {
                        continue;
                    }
                    let (seg_id, _) = task_id_to_seg(raw_id);
                    let s = seg_id as usize;
                    seg_dirty_tasks[s] += 1;
                    match item {
                        PendingItem::Delete { .. } => {}
                        PendingItem::Put { meta, data, .. } => {
                            if let Some(m) = meta {
                                seg_dirty_bytes[s] += payload_est_bytes(m);
                            }
                            if let Some(d) = data {
                                seg_dirty_bytes[s] += payload_est_bytes(d);
                            }
                        }
                    }
                }

                let mut total_dirty_bytes = 0u64;
                let mut compacted_bytes = 0u64;
                for s in 0..num_segments {
                    if seg_dirty_tasks[s] == 0 {
                        continue;
                    }
                    total_dirty_bytes += seg_dirty_bytes[s];
                    let old_meta_b = cur_snap
                        .base
                        .meta_segments
                        .get(s)
                        .and_then(|o| o.as_ref())
                        .map_or(0, |seg| seg.file_bytes());
                    let old_data_b = cur_snap
                        .base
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

                // Guarantee progress: if delta size was large, compact the hottest remaining
                // segments until at least half of all dirty bytes are retired.
                if total_dirty_bytes >= DELTA_COMPACT_DEAD_BYTES
                    && compacted_bytes * 2 < total_dirty_bytes
                {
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
            }

            // Route prior delta deleted_hashes to either compacted HT shards or carry-forward.
            for &(old_hash, tid) in &cur_snap.delta.deleted_hashes {
                let raw_id = *tid;
                let seg_idx = if raw_id > 0 && (raw_id as usize) <= num_slots_total {
                    task_id_to_seg(raw_id).0 as usize
                } else {
                    usize::MAX
                };
                if seg_idx < num_segments && !compact_seg[seg_idx] {
                    carry_deleted_hashes.push((old_hash, tid));
                } else {
                    ht_deletes_by_shard[ht_shard_index(old_hash)].insert(tid);
                }
            }

            // 1. Fold delta entries that are NOT superseded by `incoming_by_id`.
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
                    carry_entries.push(CarryDeltaEntry {
                        task_id: tid,
                        flags: loc.flags,
                        task_hash: loc.task_hash,
                        meta: ((loc.flags & DFLAG_HAS_META) != 0).then_some(CarryBlob::OldDelta {
                            abs_off: loc.meta_abs_off,
                            len_raw: loc.meta_len_raw,
                        }),
                        data: ((loc.flags & DFLAG_HAS_DATA) != 0).then_some(CarryBlob::OldDelta {
                            abs_off: loc.data_abs_off,
                            len_raw: loc.data_len_raw,
                        }),
                    });
                    continue;
                }

                if (loc.flags & DFLAG_DELETED) != 0 {
                    meta_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
                    data_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
                    continue;
                }
                if (loc.flags & DFLAG_HAS_HASH) != 0 {
                    ht_adds_by_shard[ht_shard_index(loc.task_hash)].push((loc.task_hash, tid));
                }
                if (loc.flags & DFLAG_HAS_META) != 0 {
                    meta_entries_by_seg[seg_idx].push((
                        local_u32,
                        SegmentSlotUpdate::DeltaRaw {
                            abs_off: loc.meta_abs_off,
                            len_raw: loc.meta_len_raw,
                        },
                    ));
                } else if (loc.flags & DFLAG_REPLACED) != 0 {
                    meta_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
                }
                if (loc.flags & DFLAG_HAS_DATA) != 0 {
                    data_entries_by_seg[seg_idx].push((
                        local_u32,
                        SegmentSlotUpdate::DeltaRaw {
                            abs_off: loc.data_abs_off,
                            len_raw: loc.data_len_raw,
                        },
                    ));
                } else if (loc.flags & DFLAG_REPLACED) != 0 {
                    data_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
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
                            carry_deleted_hashes.push((task_type_hash, tid));
                            if let Some(p) = prev_delta
                                && (p.flags & DFLAG_HAS_HASH) != 0
                            {
                                carry_deleted_hashes.push((p.task_hash, tid));
                            }
                            carry_entries.push(CarryDeltaEntry {
                                task_id: tid,
                                flags: DFLAG_DELETED,
                                task_hash: 0,
                                meta: None,
                                data: None,
                            });
                        }
                        PendingItem::Put {
                            meta,
                            data,
                            task_type_hash,
                            ..
                        } => {
                            let replaced = prev_delta
                                .is_some_and(|p| (p.flags & (DFLAG_DELETED | DFLAG_REPLACED)) != 0);
                            let prev_live = prev_delta.filter(|p| (p.flags & DFLAG_DELETED) == 0);
                            let mut flags = if replaced { DFLAG_REPLACED } else { 0 };
                            let c_meta = if let Some(m) = meta {
                                flags |= DFLAG_HAS_META;
                                let (b, lr) = payload_to_compressed(m);
                                Some(CarryBlob::Owned(b, lr))
                            } else if let Some(p) = prev_live
                                && (p.flags & DFLAG_HAS_META) != 0
                            {
                                flags |= DFLAG_HAS_META;
                                Some(CarryBlob::OldDelta {
                                    abs_off: p.meta_abs_off,
                                    len_raw: p.meta_len_raw,
                                })
                            } else {
                                None
                            };
                            let c_data = if let Some(d) = data {
                                flags |= DFLAG_HAS_DATA;
                                let (b, lr) = payload_to_compressed(d);
                                Some(CarryBlob::Owned(b, lr))
                            } else if let Some(p) = prev_live
                                && (p.flags & DFLAG_HAS_DATA) != 0
                            {
                                flags |= DFLAG_HAS_DATA;
                                Some(CarryBlob::OldDelta {
                                    abs_off: p.data_abs_off,
                                    len_raw: p.data_len_raw,
                                })
                            } else {
                                None
                            };
                            let task_hash = if let Some(h) = task_type_hash {
                                flags |= DFLAG_HAS_HASH;
                                h
                            } else if let Some(p) = prev_live
                                && (p.flags & DFLAG_HAS_HASH) != 0
                            {
                                flags |= DFLAG_HAS_HASH;
                                p.task_hash
                            } else {
                                0
                            };
                            carry_entries.push(CarryDeltaEntry {
                                task_id: tid,
                                flags,
                                task_hash,
                                meta: c_meta,
                                data: c_data,
                            });
                        }
                    }
                    continue;
                }

                match item {
                    PendingItem::Delete { task_type_hash, .. } => {
                        ht_deletes_by_shard[ht_shard_index(task_type_hash)].insert(tid);
                        if let Some(p) = prev_delta
                            && (p.flags & DFLAG_HAS_HASH) != 0
                        {
                            ht_deletes_by_shard[ht_shard_index(p.task_hash)].insert(tid);
                        }
                        meta_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
                        data_entries_by_seg[seg_idx].push((local_u32, SegmentSlotUpdate::Absent));
                    }
                    PendingItem::Put {
                        meta,
                        data,
                        task_type_hash,
                        ..
                    } => {
                        let replaced = prev_delta
                            .is_some_and(|p| (p.flags & (DFLAG_DELETED | DFLAG_REPLACED)) != 0);
                        let prev_live = prev_delta.filter(|p| (p.flags & DFLAG_DELETED) == 0);

                        if let Some(h) = task_type_hash {
                            ht_adds_by_shard[ht_shard_index(h)].push((h, tid));
                        } else if let Some(p) = prev_live
                            && (p.flags & DFLAG_HAS_HASH) != 0
                        {
                            ht_adds_by_shard[ht_shard_index(p.task_hash)].push((p.task_hash, tid));
                        }

                        if let Some(m) = meta {
                            meta_entries_by_seg[seg_idx]
                                .push((local_u32, SegmentSlotUpdate::Payload(m)));
                        } else if let Some(p) = prev_live
                            && (p.flags & DFLAG_HAS_META) != 0
                        {
                            meta_entries_by_seg[seg_idx].push((
                                local_u32,
                                SegmentSlotUpdate::DeltaRaw {
                                    abs_off: p.meta_abs_off,
                                    len_raw: p.meta_len_raw,
                                },
                            ));
                        } else if replaced {
                            meta_entries_by_seg[seg_idx]
                                .push((local_u32, SegmentSlotUpdate::Absent));
                        }

                        if let Some(d) = data {
                            data_entries_by_seg[seg_idx]
                                .push((local_u32, SegmentSlotUpdate::Payload(d)));
                        } else if let Some(p) = prev_live
                            && (p.flags & DFLAG_HAS_DATA) != 0
                        {
                            data_entries_by_seg[seg_idx].push((
                                local_u32,
                                SegmentSlotUpdate::DeltaRaw {
                                    abs_off: p.data_abs_off,
                                    len_raw: p.data_len_raw,
                                },
                            ));
                        } else if replaced {
                            data_entries_by_seg[seg_idx]
                                .push((local_u32, SegmentSlotUpdate::Absent));
                        }
                    }
                }
            }
        }

        let mut next_manifest = self.manifest.lock().clone();
        next_manifest.next_free_task_id = new_next_id;
        next_manifest.gc_roots = gc_roots.to_vec();
        if next_manifest.meta_seg_gens.len() < num_segments {
            next_manifest.meta_seg_gens.resize(num_segments, 0);
        }
        if next_manifest.data_seg_gens.len() < num_segments {
            next_manifest.data_seg_gens.resize(num_segments, 0);
        }

        let seg_num_slots = |seg_id: u32| -> usize {
            let start = (seg_id as usize) * SEGMENT_TASKS;
            num_slots_total.saturating_sub(start).min(SEGMENT_TASKS)
        };

        // Plan segment jobs: ONLY segments selected for compaction that have updates!
        type SegJob = (u32, u32, Vec<(u32, SegmentSlotUpdate)>);
        let meta_jobs: Vec<SegJob> = meta_entries_by_seg
            .into_iter()
            .enumerate()
            .filter(|(_, entries)| !entries.is_empty())
            .map(|(seg_idx, entries)| {
                let new_gen = next_manifest.meta_seg_gens[seg_idx] + 1;
                (seg_idx as u32, new_gen, entries)
            })
            .collect();

        let data_jobs: Vec<SegJob> = data_entries_by_seg
            .into_iter()
            .enumerate()
            .filter(|(_, entries)| !entries.is_empty())
            .map(|(seg_idx, entries)| {
                let new_gen = next_manifest.data_seg_gens[seg_idx] + 1;
                (seg_idx as u32, new_gen, entries)
            })
            .collect();

        let ht_jobs: Vec<(usize, u32)> = (0..HT_SHARDS)
            .filter(|&s| !ht_adds_by_shard[s].is_empty() || !ht_deletes_by_shard[s].is_empty())
            .map(|s| (s, next_manifest.ht_gens[s] + 1))
            .collect();

        let delta_reader = cur_snap.delta.reader.as_deref();
        let meta_jobs_count = meta_jobs.len();
        let data_jobs_count = data_jobs.len();
        let ht_jobs_count = ht_jobs.len();
        let carried_count = carry_entries.len();

        // Execute meta segments, data segments, and HT shards in parallel!
        let ((meta_res, data_res), ht_res) = rayon::join(
            || {
                rayon::join(
                    || {
                        meta_jobs
                            .into_par_iter()
                            .map(|(seg_id, new_gen, entries)| {
                                let slots = seg_num_slots(seg_id);
                                let upd = SegmentUpdates::from_entries(slots, entries);
                                let old = cur_snap
                                    .base
                                    .meta_segments
                                    .get(seg_id as usize)
                                    .and_then(|o| o.as_deref());
                                let wrote = write_segment(
                                    &self.dir,
                                    seg_id,
                                    new_gen,
                                    SegmentKind::Meta,
                                    slots,
                                    old,
                                    &upd,
                                    delta_reader,
                                )?;
                                drop(upd);
                                Ok::<_, anyhow::Error>((
                                    seg_id,
                                    new_gen,
                                    wrote.map(|(seg, w)| (Arc::new(seg), w)),
                                ))
                            })
                            .collect::<Result<Vec<_>>>()
                    },
                    || {
                        data_jobs
                            .into_par_iter()
                            .map(|(seg_id, new_gen, entries)| {
                                let slots = seg_num_slots(seg_id);
                                let upd = SegmentUpdates::from_entries(slots, entries);
                                let old = cur_snap
                                    .base
                                    .data_segments
                                    .get(seg_id as usize)
                                    .and_then(|o| o.as_deref());
                                let wrote = write_segment(
                                    &self.dir,
                                    seg_id,
                                    new_gen,
                                    SegmentKind::Data,
                                    slots,
                                    old,
                                    &upd,
                                    delta_reader,
                                )?;
                                drop(upd);
                                Ok::<_, anyhow::Error>((
                                    seg_id,
                                    new_gen,
                                    wrote.map(|(seg, w)| (Arc::new(seg), w)),
                                ))
                            })
                            .collect::<Result<Vec<_>>>()
                    },
                )
            },
            || {
                ht_jobs
                    .into_par_iter()
                    .map(|(shard, new_gen)| {
                        let old = cur_snap.base.ht_shards[shard].as_deref();
                        let (ht, written) = write_ht_shard(
                            &self.dir,
                            shard,
                            new_gen,
                            old,
                            &ht_adds_by_shard[shard],
                            &ht_deletes_by_shard[shard],
                        )?;
                        Ok::<_, anyhow::Error>((shard, new_gen, Arc::new(ht), written))
                    })
                    .collect::<Result<Vec<_>>>()
            },
        );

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

        for (seg_id, new_gen, wrote) in meta_res? {
            match wrote {
                Some((new_seg, written)) => {
                    bytes_written += written;
                    if let Some(old) = next_meta_segs[seg_id as usize].replace(new_seg) {
                        bytes_deleted += old.file_bytes();
                        obsolete_segs.push(old);
                    }
                    next_manifest.meta_seg_gens[seg_id as usize] = new_gen;
                }
                None => {
                    dropped_empty_segs += 1;
                    if let Some(old) = next_meta_segs[seg_id as usize].take() {
                        bytes_deleted += old.file_bytes();
                        obsolete_segs.push(old);
                    }
                    next_manifest.meta_seg_gens[seg_id as usize] = 0;
                }
            }
        }
        for (seg_id, new_gen, wrote) in data_res? {
            match wrote {
                Some((new_seg, written)) => {
                    bytes_written += written;
                    if let Some(old) = next_data_segs[seg_id as usize].replace(new_seg) {
                        bytes_deleted += old.file_bytes();
                        obsolete_segs.push(old);
                    }
                    next_manifest.data_seg_gens[seg_id as usize] = new_gen;
                }
                None => {
                    dropped_empty_segs += 1;
                    if let Some(old) = next_data_segs[seg_id as usize].take() {
                        bytes_deleted += old.file_bytes();
                        obsolete_segs.push(old);
                    }
                    next_manifest.data_seg_gens[seg_id as usize] = 0;
                }
            }
        }
        for (shard, new_gen, new_ht, written) in ht_res? {
            bytes_written += written;
            if let Some(old) = next_ht_shards[shard].replace(new_ht) {
                bytes_deleted += old.file_bytes();
                obsolete_hts.push(old);
            }
            next_manifest.ht_gens[shard] = new_gen;
        }

        // Rotate delta generation whenever the old delta was non-empty or entries are carried
        // forward into a fresh delta file.
        let rotate_delta = !cur_snap.delta.is_empty()
            || !carry_entries.is_empty()
            || !carry_deleted_hashes.is_empty();
        let old_delta_reader = if rotate_delta {
            next_manifest.delta_gen = next_manifest.delta_gen.wrapping_add(1).max(1);
            bytes_deleted += cur_snap.delta.file_bytes;
            cur_snap.delta.reader.clone()
        } else {
            None
        };
        let new_delta_gen = next_manifest.delta_gen;

        let (next_delta, carried_bytes) = write_carried_delta(
            &self.dir,
            new_delta_gen,
            new_next_id,
            delta_reader,
            carry_entries,
            carry_deleted_hashes,
        )?;
        bytes_written += carried_bytes;

        // Atomic manifest commit!
        bytes_written += next_manifest.write_atomic(&self.dir)?;
        *self.manifest.lock() = next_manifest;

        // Publish new immutable snapshot atomically to all reader shards.
        let next_base = Arc::new(BaseState {
            meta_segments: next_meta_segs,
            data_segments: next_data_segs,
            ht_shards: next_ht_shards,
        });
        self.snapshot.store(Arc::new(DbSnapshot {
            base: next_base,
            delta: Arc::new(next_delta),
        }));

        // Mark obsolete files for deletion once all in-flight readers drop `cur_snap`.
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
                "[turbo-tasks-backend] segmented persist: mode=segment_compact slots={} \
                 incoming={} meta_segs={}/{} data_segs={}/{} ht_shards={}/{} dropped_empty={} \
                 carried={} carried_mib={:.2} written_mib={:.2} deleted_mib={:.2} elapsed={:?}",
                num_slots_total,
                incoming_count,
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

#[cfg(test)]
mod tests {
    use std::fs::OpenOptions;

    use super::*;
    use crate::{
        backend::{TrackOutcome, storage_schema::TaskStorageAccessors},
        data::{AggregationNumber, OutputValue},
        utils::test_temp_dir::test_temp_dir,
    };

    const TEST_OPTS: BackingStorageOptions = BackingStorageOptions {
        is_ci: false,
        is_short_session: true,
        skip_compaction: false,
    };

    struct Untracked(TaskStorage);
    impl TaskStorageAccessors for Untracked {
        fn typed(&self) -> &TaskStorage {
            &self.0
        }
        fn typed_mut(&mut self) -> &mut TaskStorage {
            &mut self.0
        }
        fn track_modification(
            &mut self,
            _category: SpecificTaskDataCategory,
            _name: &str,
        ) -> TrackOutcome {
            TrackOutcome::NoChange
        }
        fn undo_track_modification(&mut self, _outcome: TrackOutcome) {}
        fn check_access(&self, _category: SpecificTaskDataCategory) {}
    }

    fn agg_base(storage: TaskStorage) -> u32 {
        Untracked(storage)
            .get_aggregation_number()
            .map_or(0, |a| a.base)
    }

    fn has_out_dep(storage: TaskStorage, dep: TaskId) -> bool {
        Untracked(storage).iter_output_dependent().any(|t| t == dep)
    }

    fn encoded_storage(seed: u32, category: SpecificTaskDataCategory) -> Box<[u8]> {
        let mut task = Untracked(TaskStorage::new());
        task.set_aggregation_number(AggregationNumber {
            base: seed,
            distance: 0,
            effective: seed,
        });
        task.set_output(OutputValue::Output(tid(seed + 1)));
        assert!(task.add_children(tid(seed + 100)));
        task.push_output_dependent(tid(seed + 200));

        let mut buf = turbo_bincode::TurboBincodeBuffer::new();
        task.0
            .encode(
                category,
                &mut turbo_bincode::new_turbo_bincode_encoder(&mut buf),
            )
            .unwrap();
        buf.to_vec().into_boxed_slice()
    }

    /// Produces a >8 KiB encoded `TaskData` storage to exercise standalone large-value spill.
    fn encoded_large_data_storage(seed: u32) -> Box<[u8]> {
        let mut task = Untracked(TaskStorage::new());
        for k in 0u32..5000 {
            task.push_output_dependent(tid(seed + 10_000 + k * 200));
        }
        let mut buf = turbo_bincode::TurboBincodeBuffer::new();
        task.0
            .encode(
                SpecificTaskDataCategory::Data,
                &mut turbo_bincode::new_turbo_bincode_encoder(&mut buf),
            )
            .unwrap();
        assert!(
            buf.len() > segment::MAX_INLINE_VALUE_SIZE,
            "expected >4 KiB payload, got {} B",
            buf.len()
        );
        buf.to_vec().into_boxed_slice()
    }

    fn encoded_empty_storage(category: SpecificTaskDataCategory) -> Box<[u8]> {
        let storage = TaskStorage::new();
        let mut buf = turbo_bincode::TurboBincodeBuffer::new();
        storage
            .encode(
                category,
                &mut turbo_bincode::new_turbo_bincode_encoder(&mut buf),
            )
            .unwrap();
        buf.to_vec().into_boxed_slice()
    }

    fn tid(n: u32) -> TaskId {
        TaskId::try_from(n).unwrap()
    }

    fn ttl(n: u64) -> TtlCounter {
        TtlCounter::FirstStale(n)
    }

    fn put_item(
        task_id: TaskId,
        meta: Option<Box<[u8]>>,
        data: Option<Box<[u8]>>,
        task_type_hash: Option<[u8; 8]>,
    ) -> SnapshotItem {
        SnapshotItem::Put {
            task_id,
            meta,
            data,
            task_type_hash,
            #[cfg(feature = "print_cache_item_size")]
            stats: Default::default(),
        }
    }

    #[test]
    fn full_lifecycle() -> Result<()> {
        let dir = test_temp_dir()?;
        let path = dir.path().to_path_buf();

        // 1. Cold write across 2 segments (including >4 KiB spilled large value at tid(10) and
        //    tid(SEGMENT_TASKS + 5))
        let seg1_tid = tid(SEGMENT_TASKS as u32 + 5);
        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            assert!(db.is_empty());
            assert_eq!(db.next_free_task_id()?, tid(1));
            assert!(db.roots()?.is_empty());

            let mut items: Vec<SnapshotItem> = (1u32..=100)
                .map(|i| {
                    let data = if i == 10 {
                        encoded_large_data_storage(10)
                    } else {
                        encoded_storage(i, SpecificTaskDataCategory::Data)
                    };
                    put_item(
                        tid(i),
                        Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                        Some(data),
                        Some((i as u64 * 0x1000_0001).to_le_bytes()),
                    )
                })
                .collect();
            items.push(put_item(
                seg1_tid,
                Some(encoded_storage(9001, SpecificTaskDataCategory::Meta)),
                Some(encoded_large_data_storage(9001)),
                Some(0xF123_4567_89AB_CDEFu64.to_le_bytes()),
            ));
            let meta =
                db.save_snapshot(Some(vec![(tid(1), ttl(5)), (tid(2), ttl(10))]), vec![items])?;
            assert_eq!(meta.meta_items, 101);
            assert_eq!(meta.data_items, 101);
            assert!(path.join(MANIFEST_FILE).exists());
            assert!(
                path.join(segment_file_name(0, 1, SegmentKind::Data))
                    .exists()
            );
            assert!(
                path.join(segment_file_name(1, 1, SegmentKind::Data))
                    .exists()
            );
        }

        // 2. Reopen, verify small & large values across both segments, then apply delta updates
        //    ONLY in segment 0.
        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            assert!(!db.is_empty());
            assert_eq!(db.next_free_task_id()?, tid(*seg1_tid + 1));
            assert_eq!(db.roots()?, vec![(tid(1), ttl(5)), (tid(2), ttl(10))]);
            assert_eq!(
                db.lookup_hash_candidates(42u64 * 0x1000_0001)?.as_slice(),
                &[tid(42)]
            );
            assert_eq!(
                db.lookup_hash_candidates(0xF123_4567_89AB_CDEFu64)?
                    .as_slice(),
                &[seg1_tid]
            );
            assert!(has_out_dep(
                db.lookup_data(tid(10), SpecificTaskDataCategory::Data)?
                    .unwrap(),
                tid(10 + 10_000 + 4999 * 200)
            ));
            assert!(has_out_dep(
                db.lookup_data(seg1_tid, SpecificTaskDataCategory::Data)?
                    .unwrap(),
                tid(9001 + 10_000 + 4999 * 200)
            ));

            let items = vec![
                put_item(
                    tid(5),
                    Some(encoded_storage(500, SpecificTaskDataCategory::Meta)),
                    None,
                    None,
                ),
                put_item(
                    tid(6),
                    None,
                    Some(encoded_storage(600, SpecificTaskDataCategory::Data)),
                    None,
                ),
                SnapshotItem::Delete {
                    task_id: tid(7),
                    task_type_hash: (7u64 * 0x1000_0001).to_le_bytes(),
                },
                put_item(
                    tid(8),
                    Some(encoded_empty_storage(SpecificTaskDataCategory::Meta)),
                    None,
                    None,
                ),
                put_item(
                    tid(101),
                    Some(encoded_storage(101, SpecificTaskDataCategory::Meta)),
                    Some(encoded_large_data_storage(101)),
                    Some((101u64 * 0x1000_0001).to_le_bytes()),
                ),
            ];
            db.save_snapshot(None, vec![items])?;

            assert_eq!(
                agg_base(
                    db.lookup_data(tid(5), SpecificTaskDataCategory::Meta)?
                        .unwrap()
                ),
                500
            );
            assert!(has_out_dep(
                db.lookup_data(tid(5), SpecificTaskDataCategory::Data)?
                    .unwrap(),
                tid(205)
            ));
            assert!(
                db.lookup_data(tid(7), SpecificTaskDataCategory::Meta)?
                    .is_none()
            );
            assert!(db.lookup_hash_candidates(7u64 * 0x1000_0001)?.is_empty());
            assert!(
                db.lookup_data(tid(8), SpecificTaskDataCategory::Meta)?
                    .is_some()
            );
        }

        // 3. Reopen, reuse deleted TaskId 7 with meta-only, batch lookup, and selective compact!
        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            let items = vec![put_item(
                tid(7),
                Some(encoded_storage(777, SpecificTaskDataCategory::Meta)),
                None,
                Some(0xDEAD_BEEF_CAFE_BABEu64.to_le_bytes()),
            )];
            db.save_snapshot(Some(vec![(tid(101), ttl(1))]), vec![items])?;

            assert_eq!(
                agg_base(
                    db.lookup_data(tid(7), SpecificTaskDataCategory::Meta)?
                        .unwrap()
                ),
                777
            );
            assert!(
                db.lookup_data(tid(7), SpecificTaskDataCategory::Data)?
                    .is_none()
            );
            assert!(db.lookup_hash_candidates(7u64 * 0x1000_0001)?.is_empty());
            assert_eq!(
                db.lookup_hash_candidates(0xDEAD_BEEF_CAFE_BABEu64)?
                    .as_slice(),
                &[tid(7)]
            );

            // Batch lookup across delta + base seg 0 + base seg 1 + large + missing
            let query_ids = [
                tid(5),
                tid(6),
                tid(7),
                tid(8),
                tid(10),
                tid(42),
                tid(101),
                seg1_tid,
                tid(999),
            ];
            let results: Vec<Mutex<Option<Option<u32>>>> =
                (0..query_ids.len()).map(|_| Mutex::new(None)).collect();
            db.batch_lookup_data(&query_ids, SpecificTaskDataCategory::Meta, |idx, st| {
                *results[idx].lock() = Some(st.map(agg_base));
                Ok(())
            })?;
            let got: Vec<Option<u32>> = results.iter().map(|m| m.lock().unwrap()).collect();
            assert_eq!(
                got,
                vec![
                    Some(500),
                    Some(6),
                    Some(777),
                    Some(0),
                    Some(10),
                    Some(42),
                    Some(101),
                    Some(9001),
                    None,
                ]
            );

            // Selective compaction: ONLY segment 0 should advance to gen 2; segment 1 stays gen 1!
            let stats = db.force_compact()?.expect("should compact pending deltas");
            assert!(stats.bytes_written > 0);
            let m = db.manifest.lock().clone();
            assert_eq!(m.meta_seg_gens[0], 2);
            assert_eq!(m.data_seg_gens[0], 2);
            assert_eq!(
                m.meta_seg_gens[1], 1,
                "untouched segment 1 meta must not be rewritten"
            );
            assert_eq!(
                m.data_seg_gens[1], 1,
                "untouched segment 1 data must not be rewritten"
            );
        }

        // 4. Reopen after selective compaction and verify every invariant (including raw-copied
        //    large value at tid(10) and newly-spilled large value at tid(101)!)
        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            assert_eq!(db.roots()?, vec![(tid(101), ttl(1))]);
            assert_eq!(
                agg_base(
                    db.lookup_data(tid(5), SpecificTaskDataCategory::Meta)?
                        .unwrap()
                ),
                500
            );
            assert!(has_out_dep(
                db.lookup_data(tid(5), SpecificTaskDataCategory::Data)?
                    .unwrap(),
                tid(205)
            ));
            assert_eq!(
                agg_base(
                    db.lookup_data(tid(7), SpecificTaskDataCategory::Meta)?
                        .unwrap()
                ),
                777
            );
            assert!(
                db.lookup_data(tid(7), SpecificTaskDataCategory::Data)?
                    .is_none()
            );
            assert!(db.lookup_hash_candidates(7u64 * 0x1000_0001)?.is_empty());
            assert_eq!(
                db.lookup_hash_candidates(0xDEAD_BEEF_CAFE_BABEu64)?
                    .as_slice(),
                &[tid(7)]
            );
            assert!(
                db.lookup_data(tid(8), SpecificTaskDataCategory::Meta)?
                    .is_some()
            );
            assert!(has_out_dep(
                db.lookup_data(tid(10), SpecificTaskDataCategory::Data)?
                    .unwrap(),
                tid(10 + 10_000 + 4999 * 200)
            ));
            assert!(has_out_dep(
                db.lookup_data(tid(101), SpecificTaskDataCategory::Data)?
                    .unwrap(),
                tid(101 + 10_000 + 4999 * 200)
            ));
            assert!(has_out_dep(
                db.lookup_data(seg1_tid, SpecificTaskDataCategory::Data)?
                    .unwrap(),
                tid(9001 + 10_000 + 4999 * 200)
            ));
        }

        Ok(())
    }

    #[test]
    fn auto_compaction_and_torn_delta_tail_recovery() -> Result<()> {
        let dir = test_temp_dir()?;
        let path = dir.path().to_path_buf();

        // Cold base with 200 tasks
        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            let items: Vec<SnapshotItem> = (1u32..=200)
                .map(|i| {
                    put_item(
                        tid(i),
                        Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                        Some(encoded_storage(i, SpecificTaskDataCategory::Data)),
                        Some((i as u64 * 0x9E37_79B9).to_le_bytes()),
                    )
                })
                .collect();
            db.save_snapshot(None, vec![items])?;
        }

        // Append > DELTA_COMPACT_MAX_RECORDS to trigger automatic selective compaction, then do 2
        // more delta appends and corrupt the delta tail.
        let active_delta_gen: u32;
        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            db.save_snapshot(
                None,
                vec![vec![SnapshotItem::Delete {
                    task_id: tid(2),
                    task_type_hash: (2u64 * 0x9E37_79B9).to_le_bytes(),
                }]],
            )?;
            for step in 1u32..=20 {
                db.save_snapshot(
                    None,
                    vec![vec![put_item(
                        tid(1),
                        Some(encoded_storage(1000 + step, SpecificTaskDataCategory::Meta)),
                        None,
                        None,
                    )]],
                )?;
            }
            active_delta_gen = db.manifest.lock().delta_gen;
            // Automatic compaction should have rotated delta_gen past 1
            assert!(active_delta_gen > 1);
            // Write one more valid delta record on the new delta generation
            db.save_snapshot(
                None,
                vec![vec![put_item(
                    tid(3),
                    Some(encoded_storage(333, SpecificTaskDataCategory::Meta)),
                    None,
                    None,
                )]],
            )?;
        }

        // Append garbage bytes simulating a torn crash
        {
            let delta_path = path.join(delta_file_name(active_delta_gen));
            let mut f = OpenOptions::new().append(true).open(&delta_path)?;
            f.write_all(&[0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06])?;
        }

        // Reopen in File (pread) mode: torn tail truncated, all live state preserved
        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            assert_eq!(
                agg_base(
                    db.lookup_data(tid(1), SpecificTaskDataCategory::Meta)?
                        .unwrap()
                ),
                1020
            );
            assert!(has_out_dep(
                db.lookup_data(tid(1), SpecificTaskDataCategory::Data)?
                    .unwrap(),
                tid(201)
            ));
            assert!(
                db.lookup_data(tid(2), SpecificTaskDataCategory::Meta)?
                    .is_none()
            );
            assert!(db.lookup_hash_candidates(2u64 * 0x9E37_79B9)?.is_empty());
            assert_eq!(
                agg_base(
                    db.lookup_data(tid(3), SpecificTaskDataCategory::Meta)?
                        .unwrap()
                ),
                333
            );
            assert_eq!(
                agg_base(
                    db.lookup_data(tid(150), SpecificTaskDataCategory::Meta)?
                        .unwrap()
                ),
                150
            );
        }

        Ok(())
    }

    #[test]
    fn corrupt_segment_surfaces_cache_file_unreadable() -> Result<()> {
        let dir = test_temp_dir()?;
        let path = dir.path().to_path_buf();

        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            let items = vec![put_item(
                tid(1),
                Some(encoded_storage(1, SpecificTaskDataCategory::Meta)),
                Some(encoded_storage(1, SpecificTaskDataCategory::Data)),
                Some(0x1234_5678u64.to_le_bytes()),
            )];
            db.save_snapshot(None, vec![items])?;
        }

        // Flip a byte inside the compressed block payload of seg-0000-00000001.meta
        {
            let seg_path = path.join(segment_file_name(0, 1, SegmentKind::Meta));
            let mut bytes = fs::read(&seg_path)?;
            bytes[64] ^= 0xFF;
            fs::write(&seg_path, bytes)?;
        }

        let db = SegmentedDatabase::new(path, TEST_OPTS)?;
        let err = db
            .lookup_data(tid(1), SpecificTaskDataCategory::Meta)
            .expect_err("corrupt block CRC must fail");
        assert!(
            CacheFileUnreadable::find(&err).is_some(),
            "expected CacheFileUnreadable error, got: {err:?}"
        );
        Ok(())
    }

    #[test]
    fn concurrent_reads_during_delta_and_compaction_stress() -> Result<()> {
        let dir = test_temp_dir()?;
        let path = dir.path().to_path_buf();
        let db = Arc::new(SegmentedDatabase::new(path, TEST_OPTS)?);

        // Seed 256 tasks (including >4 KiB large values)
        let init: Vec<SnapshotItem> = (1u32..=256)
            .map(|i| {
                let data = if i % 32 == 0 {
                    encoded_large_data_storage(i)
                } else {
                    encoded_storage(i, SpecificTaskDataCategory::Data)
                };
                put_item(
                    tid(i),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                    Some(data),
                    Some((i as u64 * 0x517C_C1B7).to_le_bytes()),
                )
            })
            .collect();
        db.save_snapshot(None, vec![init])?;

        let done = Arc::new(AtomicBool::new(false));
        let mut readers = Vec::new();
        for t in 0..4u32 {
            let db = db.clone();
            let done = done.clone();
            readers.push(std::thread::spawn(move || -> Result<()> {
                let mut iter = 0u32;
                while !done.load(Ordering::Acquire) {
                    let id_num = ((iter.wrapping_mul(37) + t * 13) % 256) + 1;
                    let m = db
                        .lookup_data(tid(id_num), SpecificTaskDataCategory::Meta)?
                        .expect("task meta must remain readable");
                    assert!(agg_base(m) >= id_num);
                    let d = db
                        .lookup_data(tid(id_num), SpecificTaskDataCategory::Data)?
                        .expect("task data must remain readable");
                    if id_num % 32 == 0 {
                        assert!(has_out_dep(d, tid(id_num + 10_000 + 4999 * 200)));
                    } else {
                        assert!(has_out_dep(d, tid(id_num + 200)));
                    }
                    let cands = db.lookup_hash_candidates(id_num as u64 * 0x517C_C1B7)?;
                    assert_eq!(cands.as_slice(), &[tid(id_num)]);
                    iter = iter.wrapping_add(1);
                }
                Ok(())
            }));
        }

        // Hammer concurrent delta appends and forced compactions while 4 threads read continuously.
        for round in 1u32..=24 {
            let updates: Vec<SnapshotItem> = (1u32..=16)
                .map(|k| {
                    let id_num = ((round * 7 + k) % 256) + 1;
                    put_item(
                        tid(id_num),
                        Some(encoded_storage(
                            id_num + round * 1000,
                            SpecificTaskDataCategory::Meta,
                        )),
                        None,
                        None,
                    )
                })
                .collect();
            db.save_snapshot(None, vec![updates])?;
            if round % 4 == 0 {
                db.force_compact()?;
            }
        }

        done.store(true, Ordering::Release);
        for handle in readers {
            handle.join().expect("reader thread panicked")?;
        }
        Ok(())
    }

    #[test]
    fn gc_emptying_segment_deletes_segment_file() -> Result<()> {
        let dir = test_temp_dir()?;
        let path = dir.path().to_path_buf();
        let seg1_tid = tid(SEGMENT_TASKS as u32 + 10);

        // Seed tasks in segment 0 (ids 1..=64) and segment 1 (seg1_tid).
        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            let mut items: Vec<SnapshotItem> = (1u32..=64)
                .map(|i| {
                    put_item(
                        tid(i),
                        Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                        Some(encoded_storage(i, SpecificTaskDataCategory::Data)),
                        Some((i as u64 * 0x1111_2222).to_le_bytes()),
                    )
                })
                .collect();
            items.push(put_item(
                seg1_tid,
                Some(encoded_storage(7777, SpecificTaskDataCategory::Meta)),
                Some(encoded_storage(7777, SpecificTaskDataCategory::Data)),
                Some(0xCAFE_BABE_1234_5678u64.to_le_bytes()),
            ));
            db.save_snapshot(None, vec![items])?;
            assert!(
                path.join(segment_file_name(0, 1, SegmentKind::Meta))
                    .exists()
            );
            assert!(
                path.join(segment_file_name(0, 1, SegmentKind::Data))
                    .exists()
            );
            assert!(
                path.join(segment_file_name(1, 1, SegmentKind::Meta))
                    .exists()
            );
            assert!(
                path.join(segment_file_name(1, 1, SegmentKind::Data))
                    .exists()
            );
        }

        // Delete EVERY task in segment 0 and force compact.
        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            let deletes: Vec<SnapshotItem> = (1u32..=64)
                .map(|i| SnapshotItem::Delete {
                    task_id: tid(i),
                    task_type_hash: (i as u64 * 0x1111_2222).to_le_bytes(),
                })
                .collect();
            db.save_snapshot(None, vec![deletes])?;
            db.force_compact()?;
            let m = db.manifest.lock().clone();
            assert_eq!(
                m.meta_seg_gens[0], 0,
                "empty segment 0 meta must be dropped"
            );
            assert_eq!(
                m.data_seg_gens[0], 0,
                "empty segment 0 data must be dropped"
            );
            assert_eq!(
                m.meta_seg_gens[1], 1,
                "segment 1 meta must remain untouched"
            );
            assert_eq!(
                m.data_seg_gens[1], 1,
                "segment 1 data must remain untouched"
            );
        }

        // Segment 0 files should be unlinked; segment 1 remains intact on reopen.
        assert!(
            !path
                .join(segment_file_name(0, 1, SegmentKind::Meta))
                .exists()
        );
        assert!(
            !path
                .join(segment_file_name(0, 1, SegmentKind::Data))
                .exists()
        );
        let db = SegmentedDatabase::new(path, TEST_OPTS)?;
        assert!(
            db.lookup_data(tid(1), SpecificTaskDataCategory::Meta)?
                .is_none()
        );
        assert!(db.lookup_hash_candidates(0x1111_2222)?.is_empty());
        assert_eq!(
            agg_base(
                db.lookup_data(seg1_tid, SpecificTaskDataCategory::Meta)?
                    .unwrap()
            ),
            7777
        );
        assert_eq!(
            db.lookup_hash_candidates(0xCAFE_BABE_1234_5678u64)?
                .as_slice(),
            &[seg1_tid]
        );
        Ok(())
    }

    #[test]
    fn per_segment_threshold_carries_cold_segment_forward() -> Result<()> {
        let dir = test_temp_dir()?;
        let path = dir.path().to_path_buf();
        let seg1_base = SEGMENT_TASKS as u32;

        // Seed segment 0 (5000 tasks) and segment 1 (5000 tasks, so seg 1 is >100 KiB and a 1-task
        // update stays well below the 12.5% / 4096-task / 4 MiB compaction thresholds).
        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            let mut items = Vec::with_capacity(10_000);
            for i in 1u32..=5_000 {
                items.push(put_item(
                    tid(i),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Data)),
                    Some((i as u64 * 0x2222_3333).to_le_bytes()),
                ));
            }
            for i in 1u32..=5_000 {
                let id = tid(seg1_base + i);
                items.push(put_item(
                    id,
                    Some(encoded_storage(100_000 + i, SpecificTaskDataCategory::Meta)),
                    Some(encoded_storage(100_000 + i, SpecificTaskDataCategory::Data)),
                    Some(((seg1_base + i) as u64 * 0x2222_3333).to_le_bytes()),
                ));
            }
            db.save_snapshot(None, vec![items])?;
        }

        // Touch 1 tiny task in segment 1, then trigger non-forced compaction via >16 delta records
        // touching 4500 tasks in segment 0.
        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            db.save_snapshot(
                None,
                vec![vec![put_item(
                    tid(seg1_base + 1),
                    Some(encoded_storage(999_999, SpecificTaskDataCategory::Meta)),
                    None,
                    None,
                )]],
            )?;
            // 16 small appends in segment 0, then one batch of 4200 updates in segment 0 to fire
            // auto-compaction with segment 0 above SEG_COMPACT_MIN_DIRTY_TASKS and segment 1 far
            // below all thresholds.
            for step in 1u32..=15 {
                db.save_snapshot(
                    None,
                    vec![vec![put_item(
                        tid(step),
                        Some(encoded_storage(
                            50_000 + step,
                            SpecificTaskDataCategory::Meta,
                        )),
                        None,
                        None,
                    )]],
                )?;
            }
            let big_seg0: Vec<SnapshotItem> = (1u32..=4_200)
                .map(|i| {
                    put_item(
                        tid(i),
                        Some(encoded_storage(60_000 + i, SpecificTaskDataCategory::Meta)),
                        None,
                        None,
                    )
                })
                .collect();
            db.save_snapshot(None, vec![big_seg0])?;

            let m = db.manifest.lock().clone();
            assert_eq!(m.meta_seg_gens[0], 2, "hot segment 0 must be compacted");
            assert_eq!(
                m.meta_seg_gens[1], 1,
                "cold segment 1 with 1 tiny update must NOT be rewritten"
            );
            assert_eq!(
                m.data_seg_gens[1], 1,
                "cold segment 1 data must NOT be rewritten"
            );
            assert!(
                !db.snapshot.load().delta.is_empty(),
                "cold segment 1 update must be carried forward in rotated delta"
            );
        }

        // Reopen and verify BOTH compacted segment 0 and carried-forward segment 1 survive!
        {
            let db = SegmentedDatabase::new(path, TEST_OPTS)?;
            assert_eq!(
                agg_base(
                    db.lookup_data(tid(100), SpecificTaskDataCategory::Meta)?
                        .unwrap()
                ),
                60_100
            );
            assert_eq!(
                agg_base(
                    db.lookup_data(tid(seg1_base + 1), SpecificTaskDataCategory::Meta)?
                        .unwrap()
                ),
                999_999
            );
            assert!(has_out_dep(
                db.lookup_data(tid(seg1_base + 1), SpecificTaskDataCategory::Data)?
                    .unwrap(),
                tid(100_001 + 200)
            ));
        }
        Ok(())
    }

    #[test]
    fn write_error_sets_unrecoverable_and_blocks_future_writes() -> Result<()> {
        let dir = test_temp_dir()?;
        let path = dir.path().to_path_buf();
        let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
        assert!(!db.has_unrecoverable_write_error());

        // Seed a base segment so the next snapshot goes through the delta-append path.
        let items: Vec<SnapshotItem> = (1u32..=32)
            .map(|i| {
                put_item(
                    tid(i),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                    Some(encoded_storage(i, SpecificTaskDataCategory::Data)),
                    Some((i as u64 * 17).to_le_bytes()),
                )
            })
            .collect();
        db.save_snapshot(None, vec![items])?;

        // Replace the next delta log path with a directory so opening it for append fails.
        let delta_gen = db.manifest.lock().delta_gen;
        fs::create_dir(path.join(delta_file_name(delta_gen)))?;

        let err = db.save_snapshot(
            None,
            vec![vec![put_item(
                tid(1),
                Some(encoded_storage(999, SpecificTaskDataCategory::Meta)),
                None,
                None,
            )]],
        );
        assert!(err.is_err());
        assert!(db.has_unrecoverable_write_error());

        // Even after restoring the directory, subsequent writes must remain disabled.
        fs::remove_dir(path.join(delta_file_name(delta_gen)))?;
        let second = db.save_snapshot(
            None,
            vec![vec![put_item(
                tid(2),
                Some(encoded_storage(1000, SpecificTaskDataCategory::Meta)),
                None,
                None,
            )]],
        );
        assert!(second.is_err());
        assert!(db.force_compact().is_err());
        Ok(())
    }

    #[test]
    fn hash_tag_collision_and_partial_delete() -> Result<()> {
        let dir = test_temp_dir()?;
        let path = dir.path().to_path_buf();

        // Two distinct hashes that share the exact same top 4 shard bits AND 33-bit HT tag
        // (differing only in the low 27 bits), plus a third task with the identical 64-bit hash.
        let h_a: u64 = 0x5A12_3456_7800_0001;
        let h_b: u64 = 0x5A12_3456_7800_0002; // same shard (0x5) & same 33-bit tag!
        assert_eq!(ht_shard_index(h_a), ht_shard_index(h_b));
        assert_eq!(h_a >> 27, h_b >> 27);

        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            db.save_snapshot(
                None,
                vec![vec![
                    put_item(
                        tid(1),
                        Some(encoded_storage(1, SpecificTaskDataCategory::Meta)),
                        None,
                        Some(h_a.to_le_bytes()),
                    ),
                    put_item(
                        tid(2),
                        Some(encoded_storage(2, SpecificTaskDataCategory::Meta)),
                        None,
                        Some(h_b.to_le_bytes()),
                    ),
                    put_item(
                        tid(3),
                        Some(encoded_storage(3, SpecificTaskDataCategory::Meta)),
                        None,
                        Some(h_a.to_le_bytes()),
                    ),
                ]],
            )?;

            // All 3 share the same 37-bit (shard, tag), so both hashes return all 3 candidates
            // (callers verify full task identity against TaskMeta).
            let mut cands: Vec<u32> = db
                .lookup_hash_candidates(h_a)?
                .into_iter()
                .map(|t| *t)
                .collect();
            cands.sort_unstable();
            assert_eq!(cands, vec![1, 2, 3]);

            // Delete tid(1) in delta, verify tid(2) and tid(3) survive both in delta and after
            // compaction + reopen.
            db.save_snapshot(
                None,
                vec![vec![SnapshotItem::Delete {
                    task_id: tid(1),
                    task_type_hash: h_a.to_le_bytes(),
                }]],
            )?;
            let mut after_del: Vec<u32> = db
                .lookup_hash_candidates(h_a)?
                .into_iter()
                .map(|t| *t)
                .collect();
            after_del.sort_unstable();
            assert_eq!(after_del, vec![2, 3]);

            db.force_compact()?;
        }

        let db = SegmentedDatabase::new(path, TEST_OPTS)?;
        let mut reopened: Vec<u32> = db
            .lookup_hash_candidates(h_b)?
            .into_iter()
            .map(|t| *t)
            .collect();
        reopened.sort_unstable();
        assert_eq!(reopened, vec![2, 3]);
        Ok(())
    }

    #[test]
    fn orphan_sweep_and_corrupt_ht_or_delta_surface_unreadable() -> Result<()> {
        let dir = test_temp_dir()?;
        let path = dir.path().to_path_buf();
        let h1: u64 = 0x3000_1234_5678_9ABC;

        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            // Seed enough tasks so a subsequent update lands in delta-00000001.log.
            let cold: Vec<SnapshotItem> = (1u32..=32)
                .map(|i| {
                    put_item(
                        tid(i),
                        Some(encoded_storage(i, SpecificTaskDataCategory::Meta)),
                        Some(encoded_storage(i, SpecificTaskDataCategory::Data)),
                        Some((if i == 1 { h1 } else { i as u64 * 0x9E37_79B9 }).to_le_bytes()),
                    )
                })
                .collect();
            db.save_snapshot(None, vec![cold])?;

            // Append a large compressed delta payload for tid(1) so corrupting it fails
            // decompression/decode cleanly.
            db.save_snapshot(
                None,
                vec![vec![put_item(
                    tid(1),
                    None,
                    Some(encoded_large_data_storage(42)),
                    None,
                )]],
            )?;
        }

        // 1. Simulate a crash right before manifest rename: plant orphaned files.
        let orphans = [
            path.join("seg-0000-00000099.meta"),
            path.join("ht-03-00000099.bin"),
            path.join("delta-00000099.log"),
            path.join("manifest.tmp"),
        ];
        for orphan in &orphans {
            fs::write(orphan, b"orphan bytes from interrupted compaction")?;
        }

        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            for orphan in &orphans {
                assert!(
                    !orphan.exists(),
                    "orphan file {} must be swept on reopen",
                    orphan.display()
                );
            }
            assert_eq!(db.lookup_hash_candidates(h1)?.as_slice(), &[tid(1)]);
            assert!(
                db.lookup_data(tid(1), SpecificTaskDataCategory::Data)?
                    .is_some()
            );
        }

        // 2. Corrupt the delta blob payload in place and verify CacheFileUnreadable.
        let (delta_blob_off, delta_blob_len) = {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            let loc = *db.snapshot.load().delta.locs.get(&tid(1)).unwrap();
            (
                loc.data_abs_off as usize,
                (loc.data_len_raw & compression::BLOCK_LEN_MASK) as usize,
            )
        };
        let delta_path = path.join(delta_file_name(1));
        let mut delta_bytes = fs::read(&delta_path)?;
        assert!(delta_blob_len >= 8);
        for b in &mut delta_bytes[delta_blob_off..delta_blob_off + 8] {
            *b ^= 0xFF;
        }
        fs::write(&delta_path, &delta_bytes)?;

        {
            let db = SegmentedDatabase::new(path.clone(), TEST_OPTS)?;
            let err = db
                .lookup_data(tid(1), SpecificTaskDataCategory::Data)
                .expect_err("corrupt delta blob must fail");
            assert!(
                CacheFileUnreadable::find(&err).is_some(),
                "expected CacheFileUnreadable for corrupt delta blob, got: {err:?}"
            );
        }

        // 3. Corrupt the active HT shard (shard 0x3) and verify CacheFileUnreadable on lookup.
        let ht_path = path.join(ht_file_name(ht_shard_index(h1), 1));
        let mut ht_bytes = fs::read(&ht_path)?;
        ht_bytes[32] ^= 0xFF; // inside packed slot table, covered by table_crc32
        fs::write(&ht_path, &ht_bytes)?;

        {
            let db = SegmentedDatabase::new(path, TEST_OPTS)?;
            let err = db
                .lookup_hash_candidates(h1)
                .expect_err("corrupt HT shard must fail CRC check");
            assert!(
                CacheFileUnreadable::find(&err).is_some(),
                "expected CacheFileUnreadable for corrupt HT shard, got: {err:?}"
            );
        }
        Ok(())
    }
}
