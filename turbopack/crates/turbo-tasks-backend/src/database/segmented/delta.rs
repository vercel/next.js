//! Append-only framed delta log (`delta-{gen:08x}.log`).
//!
//! Small incremental snapshots append a single CRC-checked framed record without touching base
//! segments. `DeltaState::open` reads only record headers, index slices, and trailers via `pread`
//! so cold payload pages are never faulted or allocated on startup.

use std::{
    fs::{self, OpenOptions},
    io::{BufWriter, Write},
    path::Path,
    sync::Arc,
};

use anyhow::{Result, anyhow, bail};
use bincode::{Decode, Encode};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use smallvec::SmallVec;
use turbo_bincode::{turbo_bincode_decode, turbo_bincode_encode};
use turbo_tasks::TaskId;
use turbo_tasks_hash::{DeterministicHasher, Xxh3Hash64Hasher};

use crate::{
    backend::{SpecificTaskDataCategory, TtlCounter, storage_schema::TaskStorage},
    database::segmented::{
        compression::{BLOCK_LEN_MASK, compress_lz4_blob, compress_zstd_blob, decompress_blob},
        io::{FileReader, read_u32_le, read_u64_le, sync_dir},
        segment::{MAX_INLINE_VALUE_SIZE, decode_task_storage},
    },
};

const DELTA_MAGIC: u64 = u64::from_le_bytes(*b"TTDELT02");

pub(crate) const DFLAG_DELETED: u8 = 1 << 0;
pub(crate) const DFLAG_HAS_META: u8 = 1 << 1;
pub(crate) const DFLAG_HAS_DATA: u8 = 1 << 2;
pub(crate) const DFLAG_HAS_HASH: u8 = 1 << 3;
/// Task was deleted in an earlier delta and reused with the same `TaskId` before compaction;
/// prevents falling through to stale segment data.
pub(crate) const DFLAG_REPLACED: u8 = 1 << 4;

pub(crate) fn delta_file_name(generation: u32) -> String {
    format!("delta-{generation:08x}.log")
}

#[derive(Clone, Copy)]
pub(crate) struct DeltaTaskLoc {
    pub(crate) flags: u8,
    pub(crate) task_hash: u64,
    pub(crate) meta_abs_off: u64,
    pub(crate) meta_len_raw: u32,
    pub(crate) data_abs_off: u64,
    pub(crate) data_len_raw: u32,
}

impl DeltaTaskLoc {
    #[inline]
    pub(crate) fn meta_bytes(&self) -> u64 {
        if (self.flags & DFLAG_HAS_META) != 0 {
            (self.meta_len_raw & BLOCK_LEN_MASK) as u64
        } else {
            0
        }
    }

    #[inline]
    pub(crate) fn data_bytes(&self) -> u64 {
        if (self.flags & DFLAG_HAS_DATA) != 0 {
            (self.data_len_raw & BLOCK_LEN_MASK) as u64
        } else {
            0
        }
    }

    #[inline]
    pub(crate) fn blob_bytes(&self) -> u64 {
        self.meta_bytes() + self.data_bytes()
    }
}

#[derive(Encode, Decode)]
struct PersistedDeltaIndexEntry {
    task_id: TaskId,
    flags: u8,
    task_hash: u64,
    meta_rel_off: u64,
    meta_len_raw: u32,
    data_rel_off: u64,
    data_len_raw: u32,
}

#[derive(Encode, Decode)]
struct PersistedDeltaIndexBatch {
    magic: u64,
    next_free_task_id: u32,
    tasks: Vec<PersistedDeltaIndexEntry>,
    /// `(old_hash, deleted_task_id)` recorded so selective compaction can scrub the exact HT
    /// shard.
    deleted_hashes: Vec<(u64, TaskId)>,
    gc_roots: Option<Vec<(TaskId, TtlCounter)>>,
}

/// Payload representation buffered per task during `save_snapshot`.
///
/// Payloads `> MAX_INLINE_VALUE_SIZE` (4 KiB) are compressed immediately inside each parallel
/// snapshot shard iterator as `TaskStorage` is drained, dropping uncompressed buffers per-task
/// instead of holding hundreds of MiB of uncompressed bytes in RAM simultaneously.
pub(crate) enum PendingPayload {
    /// Small (`<= 4 KiB`) uncompressed bytes, ready to pack directly into a 32-task block.
    Small(Box<[u8]>),
    /// Already Zstd-compressed payload (`> 4 KiB`, or compressed on the delta path).
    Compressed {
        bytes: Box<[u8]>,
        len_raw: u32,
        is_large: bool,
    },
}

impl PendingPayload {
    /// Compresses `> 4 KiB` values immediately (or all values when `compress_all` is true).
    #[inline]
    pub(crate) fn from_raw(raw: Box<[u8]>, compress_all: bool) -> Self {
        let is_large = raw.len() > MAX_INLINE_VALUE_SIZE;
        if is_large || compress_all {
            let (comp, len_raw) = compress_zstd_blob(&raw);
            Self::Compressed {
                bytes: comp.into_boxed_slice(),
                len_raw,
                is_large,
            }
        } else {
            Self::Small(raw)
        }
    }

    /// Returns the stored byte length of this pending payload (`bytes.len()`).
    #[inline]
    pub(crate) fn byte_len(&self) -> u64 {
        match self {
            Self::Small(bytes) | Self::Compressed { bytes, .. } => bytes.len() as u64,
        }
    }
}

pub(crate) enum PendingItem {
    Put {
        task_id: TaskId,
        meta: Option<PendingPayload>,
        data: Option<PendingPayload>,
        task_type_hash: Option<u64>,
    },
    Delete {
        task_id: TaskId,
        task_type_hash: u64,
    },
}

impl PendingItem {
    pub(crate) fn task_id(&self) -> TaskId {
        match self {
            PendingItem::Put { task_id, .. } | PendingItem::Delete { task_id, .. } => *task_id,
        }
    }
}

/// In-memory index of the active `delta-{gen}.log`, updated atomically via `Arc<DbSnapshot>`.
pub(crate) struct DeltaState {
    pub(crate) generation: u32,
    pub(crate) reader: Option<Arc<FileReader>>,
    pub(crate) locs: FxHashMap<TaskId, DeltaTaskLoc>,
    pub(crate) by_hash: FxHashMap<u64, SmallVec<[TaskId; 1]>>,
    pub(crate) deleted_hashes: FxHashSet<(u64, TaskId)>,
    pub(crate) records: u32,
    pub(crate) file_bytes: u64,
    pub(crate) live_bytes: u64,
}

impl DeltaState {
    pub(crate) fn empty(generation: u32) -> Self {
        Self {
            generation,
            reader: None,
            locs: Default::default(),
            by_hash: Default::default(),
            deleted_hashes: Default::default(),
            records: 0,
            file_bytes: 0,
            live_bytes: 0,
        }
    }

    #[inline]
    pub(crate) fn is_empty(&self) -> bool {
        self.locs.is_empty() && self.deleted_hashes.is_empty() && self.records == 0
    }

    #[inline]
    pub(crate) fn dead_bytes(&self) -> u64 {
        self.file_bytes.saturating_sub(self.live_bytes)
    }

    /// Replays an existing `delta-{gen}.log` on open using targeted `pread`s of only record
    /// headers, index slices, and trailers—never reading or faulting payload bytes into RSS.
    pub(crate) fn open(
        dir: &Path,
        generation: u32,
        next_free_task_id: &mut u32,
        gc_roots: &mut Vec<(TaskId, TtlCounter)>,
    ) -> Result<Self> {
        let mut state = Self::empty(generation);
        let delta_path = dir.join(delta_file_name(generation));
        if !delta_path.exists() {
            return Ok(state);
        }
        let file_len = fs::metadata(&delta_path)?.len();
        if file_len == 0 {
            return Ok(state);
        }

        let reader = Arc::new(FileReader::open(&delta_path)?);
        let mut valid_bytes: u64 = 0;
        let mut needs_truncate = false;
        let mut pos: u64 = 0;

        while pos + 24 <= file_len {
            let Ok(hdr) = reader.read_range(pos, 24) else {
                needs_truncate = true;
                break;
            };
            let payload_len = read_u32_le(&hdr, 0) as u64;
            let expected_crc = read_u64_le(&hdr, 4);
            let body_start = pos + 12;
            let body_end = body_start.saturating_add(payload_len);
            if payload_len < 20 || body_end > file_len {
                needs_truncate = true;
                break;
            }
            let Ok(trailer_buf) = reader.read_range(body_end - 8, 8) else {
                needs_truncate = true;
                break;
            };
            let trailer = read_u64_le(&trailer_buf, 0);
            if trailer != (expected_crc ^ DELTA_MAGIC) {
                needs_truncate = true;
                break;
            }

            let idx_len_raw = read_u32_le(&hdr, 12);
            let idx_len = (idx_len_raw & BLOCK_LEN_MASK) as u64;
            let meta_blobs_len = read_u64_le(&hdr, 16);
            if 12 + idx_len + meta_blobs_len + 8 > payload_len {
                needs_truncate = true;
                break;
            }

            let Ok(idx_bytes) = reader.read_range(body_start + 12, idx_len as usize) else {
                needs_truncate = true;
                break;
            };
            let mut hasher = Xxh3Hash64Hasher::new();
            hasher.write_bytes(&hdr[12..24]);
            hasher.write_bytes(&idx_bytes);
            if hasher.finish() != expected_crc {
                needs_truncate = true;
                break;
            }

            let meta_base_abs = body_start + 12 + idx_len;
            let data_base_abs = meta_base_abs + meta_blobs_len;
            let Some(decoded_idx) = decompress_blob(&idx_bytes, idx_len_raw) else {
                needs_truncate = true;
                break;
            };
            let Ok(batch) = turbo_bincode_decode::<PersistedDeltaIndexBatch>(&decoded_idx) else {
                needs_truncate = true;
                break;
            };
            if batch.magic != DELTA_MAGIC {
                needs_truncate = true;
                break;
            }

            valid_bytes = body_end;
            pos = body_end;
            state.records += 1;
            *next_free_task_id = (*next_free_task_id).max(batch.next_free_task_id);
            if let Some(roots) = batch.gc_roots {
                *gc_roots = roots;
            }
            for (h, tid) in batch.deleted_hashes {
                state.deleted_hashes.insert((h, tid));
            }
            for entry in batch.tasks {
                state.apply_entry(
                    entry.task_id,
                    entry.flags,
                    entry.task_hash,
                    ((entry.flags & DFLAG_HAS_META) != 0)
                        .then_some((meta_base_abs + entry.meta_rel_off, entry.meta_len_raw)),
                    ((entry.flags & DFLAG_HAS_DATA) != 0)
                        .then_some((data_base_abs + entry.data_rel_off, entry.data_len_raw)),
                );
            }
        }
        if pos < file_len {
            needs_truncate = true;
        }

        if needs_truncate {
            drop(reader);
            OpenOptions::new()
                .write(true)
                .open(&delta_path)?
                .set_len(valid_bytes)?;
            if valid_bytes > 0 {
                state.reader = Some(Arc::new(FileReader::open(&delta_path)?));
            }
        } else if valid_bytes > 0 {
            state.reader = Some(reader);
        }
        state.file_bytes = valid_bytes;
        Ok(state)
    }

    pub(crate) fn apply_entry(
        &mut self,
        tid: TaskId,
        rec_flags: u8,
        rec_hash: u64,
        rec_meta: Option<(u64, u32)>,
        rec_data: Option<(u64, u32)>,
    ) {
        let prev = self.locs.get(&tid).copied();
        let loc = merge_delta_loc(prev, rec_flags, rec_hash, rec_meta, rec_data);
        if let Some(old_loc) = prev {
            self.live_bytes = self.live_bytes.saturating_sub(old_loc.blob_bytes());
            if (old_loc.flags & DFLAG_HAS_HASH) != 0
                && ((loc.flags & DFLAG_DELETED) != 0
                    || ((loc.flags & DFLAG_HAS_HASH) != 0 && loc.task_hash != old_loc.task_hash))
                && let Some(bucket) = self.by_hash.get_mut(&old_loc.task_hash)
            {
                bucket.retain(|id| *id != tid);
            }
        }
        self.live_bytes += loc.blob_bytes();
        if (loc.flags & DFLAG_DELETED) == 0 && (loc.flags & DFLAG_HAS_HASH) != 0 {
            let bucket = self.by_hash.entry(loc.task_hash).or_default();
            if !bucket.contains(&tid) {
                bucket.push(tid);
            }
        }
        self.locs.insert(tid, loc);
    }

    pub(crate) fn lookup_category(
        &self,
        loc: DeltaTaskLoc,
        category: SpecificTaskDataCategory,
    ) -> Result<DeltaLookup> {
        if (loc.flags & DFLAG_DELETED) != 0 {
            return Ok(DeltaLookup::Deleted);
        }
        let (has_flag, abs_off, len_raw) = match category {
            SpecificTaskDataCategory::Meta => (
                (loc.flags & DFLAG_HAS_META) != 0,
                loc.meta_abs_off,
                loc.meta_len_raw,
            ),
            SpecificTaskDataCategory::Data => (
                (loc.flags & DFLAG_HAS_DATA) != 0,
                loc.data_abs_off,
                loc.data_len_raw,
            ),
        };
        if !has_flag {
            if (loc.flags & DFLAG_REPLACED) != 0 {
                return Ok(DeltaLookup::Deleted);
            }
            return Ok(DeltaLookup::Fallthrough);
        }
        let len = (len_raw & BLOCK_LEN_MASK) as usize;
        if len == 0 {
            return Ok(DeltaLookup::Found(decode_task_storage(&[], category)?));
        }
        let reader = self
            .reader
            .as_ref()
            .ok_or_else(|| anyhow!("missing delta reader for non-empty delta blob"))?;
        let raw_comp = reader.read_range(abs_off, len)?;
        let raw = decompress_blob(&raw_comp, len_raw)
            .ok_or_else(|| reader.unreadable(anyhow!("failed to decompress delta blob")))?;
        let storage = decode_task_storage(&raw, category).map_err(|e| reader.unreadable(e))?;
        Ok(DeltaLookup::Found(storage))
    }
}

pub(crate) enum DeltaLookup {
    Found(TaskStorage),
    Deleted,
    Fallthrough,
}

pub(crate) struct PreparedDeltaAppend {
    pub(crate) payload_len: u32,
    pub(crate) checksum: u64,
    pub(crate) idx_len_raw: u32,
    pub(crate) meta_blobs_len: u64,
    pub(crate) idx_bytes: Vec<u8>,
    pub(crate) mblobs: Vec<Box<[u8]>>,
    pub(crate) dblobs: Vec<Box<[u8]>>,
    pub(crate) trailer: u64,
    pub(crate) deleted_hashes: Vec<(u64, TaskId)>,
    pub(crate) entries: Vec<PreparedDeltaEntry>,
}

pub(crate) struct PreparedDeltaEntry {
    pub(crate) task_id: TaskId,
    pub(crate) flags: u8,
    pub(crate) task_hash: u64,
    pub(crate) meta: Option<(u64, u32)>,
    pub(crate) data: Option<(u64, u32)>,
}

#[inline]
pub(crate) fn payload_to_compressed(p: PendingPayload) -> (Box<[u8]>, u32) {
    match p {
        PendingPayload::Compressed { bytes, len_raw, .. } => (bytes, len_raw),
        PendingPayload::Small(raw) => {
            let (comp, lr) = compress_zstd_blob(&raw);
            (comp.into_boxed_slice(), lr)
        }
    }
}

pub(crate) enum CarryBlob {
    Owned(Box<[u8]>, u32),
    OldDelta { abs_off: u64, len_raw: u32 },
}

impl CarryBlob {
    #[inline]
    pub(crate) fn len_raw(&self) -> u32 {
        match self {
            Self::Owned(_, lr) | Self::OldDelta { len_raw: lr, .. } => *lr,
        }
    }

    #[inline]
    pub(crate) fn compressed_len(&self) -> u64 {
        match self {
            Self::Owned(b, _) => b.len() as u64,
            Self::OldDelta { len_raw, .. } => (*len_raw & BLOCK_LEN_MASK) as u64,
        }
    }
}

pub(crate) struct CarryDeltaEntry {
    pub(crate) task_id: TaskId,
    pub(crate) flags: u8,
    pub(crate) task_hash: u64,
    pub(crate) meta: Option<CarryBlob>,
    pub(crate) data: Option<CarryBlob>,
}

impl CarryDeltaEntry {
    pub(crate) fn from_delta_loc(task_id: TaskId, loc: DeltaTaskLoc) -> Self {
        Self {
            task_id,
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
        }
    }

    pub(crate) fn deleted(task_id: TaskId) -> Self {
        Self {
            task_id,
            flags: DFLAG_DELETED,
            task_hash: 0,
            meta: None,
            data: None,
        }
    }

    /// Merges an incoming `Put` with any prior [`DeltaTaskLoc`] for `task_id` using the same
    /// `DFLAG_DELETED`/`DFLAG_REPLACED`/`DFLAG_HAS_*` state machine as [`merge_delta_loc`].
    pub(crate) fn from_merged_put(
        task_id: TaskId,
        prev: Option<DeltaTaskLoc>,
        meta: Option<PendingPayload>,
        data: Option<PendingPayload>,
        task_type_hash: Option<u64>,
    ) -> Self {
        let (replaced, prev_live) = prev_delta_state(prev);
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
        Self {
            task_id,
            flags,
            task_hash,
            meta: c_meta,
            data: c_data,
        }
    }
}

struct FramedRecordHeader {
    payload_len: u32,
    checksum: u64,
    idx_len_raw: u32,
    meta_blobs_len: u64,
    idx_bytes: Vec<u8>,
    trailer: u64,
}

fn frame_delta_batch(
    batch: &PersistedDeltaIndexBatch,
    meta_blobs_len: u64,
    data_blobs_len: u64,
) -> Result<FramedRecordHeader> {
    let raw_idx = turbo_bincode_encode(batch)?;
    let (idx_bytes, idx_len_raw) = compress_lz4_blob(&raw_idx);
    let payload_len_u64 = 12 + idx_bytes.len() as u64 + meta_blobs_len + data_blobs_len + 8;
    if payload_len_u64 > u32::MAX as u64 {
        bail!("delta record exceeds u32 payload limit ({payload_len_u64} bytes)");
    }
    let payload_len = payload_len_u64 as u32;
    let mut hasher = Xxh3Hash64Hasher::new();
    hasher.write_bytes(&idx_len_raw.to_le_bytes());
    hasher.write_bytes(&meta_blobs_len.to_le_bytes());
    hasher.write_bytes(&idx_bytes);
    let checksum = hasher.finish();
    let trailer = checksum ^ DELTA_MAGIC;
    Ok(FramedRecordHeader {
        payload_len,
        checksum,
        idx_len_raw,
        meta_blobs_len,
        idx_bytes,
        trailer,
    })
}

fn write_framed_prefix<W: Write>(
    w: &mut W,
    payload_len: u32,
    checksum: u64,
    idx_len_raw: u32,
    meta_blobs_len: u64,
    idx_bytes: &[u8],
) -> std::io::Result<()> {
    w.write_all(&payload_len.to_le_bytes())?;
    w.write_all(&checksum.to_le_bytes())?;
    w.write_all(&idx_len_raw.to_le_bytes())?;
    w.write_all(&meta_blobs_len.to_le_bytes())?;
    w.write_all(idx_bytes)
}

fn write_carry_blob<W: Write>(
    w: &mut W,
    blob: &CarryBlob,
    old_delta_reader: Option<&FileReader>,
) -> Result<()> {
    match blob {
        CarryBlob::Owned(b, _) => {
            if !b.is_empty() {
                w.write_all(b)?;
            }
        }
        CarryBlob::OldDelta { abs_off, len_raw } => {
            let len = (*len_raw & BLOCK_LEN_MASK) as usize;
            if len > 0 {
                let dr = old_delta_reader.ok_or_else(|| anyhow!("missing old delta reader"))?;
                let raw = dr.read_range(*abs_off, len)?;
                w.write_all(&raw)?;
            }
        }
    }
    Ok(())
}

/// Writes carried-forward delta entries (from cold segments skipped during selective compaction)
/// into a fresh `delta-{new_gen}.log`, streaming old-delta blobs raw via `pread` without
/// decompressing or recompressing.
pub(crate) fn write_carried_delta(
    dir: &Path,
    new_gen: u32,
    new_next_id: u32,
    old_delta_reader: Option<&FileReader>,
    entries: Vec<CarryDeltaEntry>,
    deleted_hashes: Vec<(u64, TaskId)>,
) -> Result<(DeltaState, u64)> {
    if entries.is_empty() && deleted_hashes.is_empty() {
        return Ok((DeltaState::empty(new_gen), 0));
    }

    let mut idx_tasks = Vec::with_capacity(entries.len());
    let mut meta_blobs_len = 0u64;
    let mut data_blobs_len = 0u64;
    let mut applied_entries: Vec<PreparedDeltaEntry> = Vec::with_capacity(entries.len());

    for e in &entries {
        let meta_rel_off = meta_blobs_len;
        let meta_len_raw = e.meta.as_ref().map_or(0, CarryBlob::len_raw);
        if let Some(ref m) = e.meta {
            meta_blobs_len += m.compressed_len();
        }
        let data_rel_off = data_blobs_len;
        let data_len_raw = e.data.as_ref().map_or(0, CarryBlob::len_raw);
        if let Some(ref d) = e.data {
            data_blobs_len += d.compressed_len();
        }
        idx_tasks.push(PersistedDeltaIndexEntry {
            task_id: e.task_id,
            flags: e.flags,
            task_hash: e.task_hash,
            meta_rel_off,
            meta_len_raw,
            data_rel_off,
            data_len_raw,
        });
        applied_entries.push(PreparedDeltaEntry {
            task_id: e.task_id,
            flags: e.flags,
            task_hash: e.task_hash,
            meta: ((e.flags & DFLAG_HAS_META) != 0).then_some((meta_rel_off, meta_len_raw)),
            data: ((e.flags & DFLAG_HAS_DATA) != 0).then_some((data_rel_off, data_len_raw)),
        });
    }

    let batch = PersistedDeltaIndexBatch {
        magic: DELTA_MAGIC,
        next_free_task_id: new_next_id,
        tasks: idx_tasks,
        deleted_hashes: deleted_hashes.clone(),
        gc_roots: None,
    };
    let framed = frame_delta_batch(&batch, meta_blobs_len, data_blobs_len)?;

    let final_path = dir.join(delta_file_name(new_gen));
    let tmp_path = dir.join(format!("delta-{new_gen:08x}.log.tmp"));
    let bytes_written = 12 + framed.payload_len as u64;
    {
        let mut f = BufWriter::with_capacity(512 * 1024, fs::File::create(&tmp_path)?);
        write_framed_prefix(
            &mut f,
            framed.payload_len,
            framed.checksum,
            framed.idx_len_raw,
            framed.meta_blobs_len,
            &framed.idx_bytes,
        )?;
        for e in &entries {
            if let Some(ref m) = e.meta {
                write_carry_blob(&mut f, m, old_delta_reader)?;
            }
        }
        for e in &entries {
            if let Some(ref d) = e.data {
                write_carry_blob(&mut f, d, old_delta_reader)?;
            }
        }
        f.write_all(&framed.trailer.to_le_bytes())?;
        f.flush()?;
        f.into_inner()?.sync_data()?;
    }
    fs::rename(&tmp_path, &final_path)?;

    let new_reader = Arc::new(FileReader::open(&final_path)?);
    let meta_base_abs = 12 + 12 + framed.idx_bytes.len() as u64;
    let data_base_abs = meta_base_abs + meta_blobs_len;
    let mut state = DeltaState::empty(new_gen);
    state.reader = Some(new_reader);
    state.records = 1;
    state.file_bytes = bytes_written;
    for (h, tid) in deleted_hashes {
        state.deleted_hashes.insert((h, tid));
    }
    for e in applied_entries {
        state.apply_entry(
            e.task_id,
            e.flags,
            e.task_hash,
            e.meta.map(|(off, lr)| (meta_base_abs + off, lr)),
            e.data.map(|(off, lr)| (data_base_abs + off, lr)),
        );
    }
    Ok((state, bytes_written))
}

pub(crate) fn prepare_delta_append(
    items: Vec<PendingItem>,
    new_next_id: u32,
    roots_update: Option<Vec<(TaskId, TtlCounter)>>,
) -> Result<PreparedDeltaAppend> {
    struct EncodedItem {
        task_id: TaskId,
        flags: u8,
        task_hash: u64,
        deleted_hash: Option<u64>,
        mblob: Box<[u8]>,
        meta_len_raw: u32,
        dblob: Box<[u8]>,
        data_len_raw: u32,
    }

    let encoded: Vec<EncodedItem> = items
        .into_par_iter()
        .map(|item| match item {
            PendingItem::Delete {
                task_id,
                task_type_hash,
            } => EncodedItem {
                task_id,
                flags: DFLAG_DELETED,
                task_hash: 0,
                deleted_hash: Some(task_type_hash),
                mblob: Box::new([]),
                meta_len_raw: 0,
                dblob: Box::new([]),
                data_len_raw: 0,
            },
            PendingItem::Put {
                task_id,
                meta,
                data,
                task_type_hash,
            } => {
                let mut flags = 0u8;
                let (mblob, meta_len_raw) = if let Some(m) = meta {
                    flags |= DFLAG_HAS_META;
                    payload_to_compressed(m)
                } else {
                    (Box::new([]) as Box<[u8]>, 0)
                };
                let (dblob, data_len_raw) = if let Some(d) = data {
                    flags |= DFLAG_HAS_DATA;
                    payload_to_compressed(d)
                } else {
                    (Box::new([]) as Box<[u8]>, 0)
                };
                let task_hash = if let Some(h) = task_type_hash {
                    flags |= DFLAG_HAS_HASH;
                    h
                } else {
                    0
                };
                EncodedItem {
                    task_id,
                    flags,
                    task_hash,
                    deleted_hash: None,
                    mblob,
                    meta_len_raw,
                    dblob,
                    data_len_raw,
                }
            }
        })
        .collect();

    let mut idx_tasks = Vec::with_capacity(encoded.len());
    let mut entries = Vec::with_capacity(encoded.len());
    let mut deleted_hashes = Vec::new();
    let mut mblobs = Vec::with_capacity(encoded.len());
    let mut dblobs = Vec::with_capacity(encoded.len());
    let mut meta_blobs_len = 0u64;
    let mut data_blobs_len = 0u64;

    for e in encoded {
        if let Some(dh) = e.deleted_hash {
            deleted_hashes.push((dh, e.task_id));
        }
        let meta_rel_off = meta_blobs_len;
        meta_blobs_len += e.mblob.len() as u64;
        let data_rel_off = data_blobs_len;
        data_blobs_len += e.dblob.len() as u64;

        idx_tasks.push(PersistedDeltaIndexEntry {
            task_id: e.task_id,
            flags: e.flags,
            task_hash: e.task_hash,
            meta_rel_off,
            meta_len_raw: e.meta_len_raw,
            data_rel_off,
            data_len_raw: e.data_len_raw,
        });
        entries.push(PreparedDeltaEntry {
            task_id: e.task_id,
            flags: e.flags,
            task_hash: e.task_hash,
            meta: ((e.flags & DFLAG_HAS_META) != 0).then_some((meta_rel_off, e.meta_len_raw)),
            data: ((e.flags & DFLAG_HAS_DATA) != 0).then_some((data_rel_off, e.data_len_raw)),
        });
        if !e.mblob.is_empty() {
            mblobs.push(e.mblob);
        }
        if !e.dblob.is_empty() {
            dblobs.push(e.dblob);
        }
    }

    let batch = PersistedDeltaIndexBatch {
        magic: DELTA_MAGIC,
        next_free_task_id: new_next_id,
        tasks: idx_tasks,
        deleted_hashes: deleted_hashes.clone(),
        gc_roots: roots_update,
    };
    let framed = frame_delta_batch(&batch, meta_blobs_len, data_blobs_len)?;

    Ok(PreparedDeltaAppend {
        payload_len: framed.payload_len,
        checksum: framed.checksum,
        idx_len_raw: framed.idx_len_raw,
        meta_blobs_len: framed.meta_blobs_len,
        idx_bytes: framed.idx_bytes,
        mblobs,
        dblobs,
        trailer: framed.trailer,
        deleted_hashes,
        entries,
    })
}

/// Appends a prepared record to `delta-{gen}.log`, returning `(record_start_off, bytes_written)`.
///
/// On any write or sync error, truncates the file back to `start_off` so torn bytes can never be
/// left ahead of a subsequent append.
pub(crate) fn write_delta_append(
    dir: &Path,
    generation: u32,
    prepared: &PreparedDeltaAppend,
) -> Result<(u64, u64)> {
    let delta_path = dir.join(delta_file_name(generation));
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&delta_path)?;
    let start_off = file.metadata()?.len();
    let bytes_written = 12 + prepared.payload_len as u64;
    let write_res: std::io::Result<()> = (|| {
        let mut f = BufWriter::with_capacity(512 * 1024, &mut file);
        write_framed_prefix(
            &mut f,
            prepared.payload_len,
            prepared.checksum,
            prepared.idx_len_raw,
            prepared.meta_blobs_len,
            &prepared.idx_bytes,
        )?;
        for b in &prepared.mblobs {
            f.write_all(b)?;
        }
        for b in &prepared.dblobs {
            f.write_all(b)?;
        }
        f.write_all(&prepared.trailer.to_le_bytes())?;
        f.flush()?;
        drop(f);
        file.sync_data()
    })();
    if let Err(err) = write_res {
        let _ = file.set_len(start_off);
        return Err(err.into());
    }
    if start_off == 0 {
        sync_dir(dir)?;
    }
    Ok((start_off, bytes_written))
}

/// Classifies a previous delta entry for merge/compaction: returns `(replaced_base, live_prev)`
/// where `replaced_base` is true if any older base-segment entry has been deleted/replaced, and
/// `live_prev` is `Some(p)` only if `p` is not a tombstone.
#[inline]
pub(crate) fn prev_delta_state(prev: Option<DeltaTaskLoc>) -> (bool, Option<DeltaTaskLoc>) {
    let replaced = prev.is_some_and(|p| (p.flags & (DFLAG_DELETED | DFLAG_REPLACED)) != 0);
    let prev_live = prev.filter(|p| (p.flags & DFLAG_DELETED) == 0);
    (replaced, prev_live)
}

fn merge_delta_loc(
    prev: Option<DeltaTaskLoc>,
    rec_flags: u8,
    rec_hash: u64,
    rec_meta: Option<(u64, u32)>,
    rec_data: Option<(u64, u32)>,
) -> DeltaTaskLoc {
    if (rec_flags & DFLAG_DELETED) != 0 {
        return DeltaTaskLoc {
            flags: DFLAG_DELETED,
            task_hash: 0,
            meta_abs_off: 0,
            meta_len_raw: 0,
            data_abs_off: 0,
            data_len_raw: 0,
        };
    }

    let (prev_deleted_or_replaced, prev_live) = prev_delta_state(prev);

    let mut flags = rec_flags & DFLAG_REPLACED;
    if prev_deleted_or_replaced {
        flags |= DFLAG_REPLACED;
    }

    let (meta_abs_off, meta_len_raw) = if let Some((off, lr)) = rec_meta {
        flags |= DFLAG_HAS_META;
        (off, lr)
    } else if let Some(p) = prev_live
        && (p.flags & DFLAG_HAS_META) != 0
    {
        flags |= DFLAG_HAS_META;
        (p.meta_abs_off, p.meta_len_raw)
    } else {
        (0, 0)
    };

    let (data_abs_off, data_len_raw) = if let Some((off, lr)) = rec_data {
        flags |= DFLAG_HAS_DATA;
        (off, lr)
    } else if let Some(p) = prev_live
        && (p.flags & DFLAG_HAS_DATA) != 0
    {
        flags |= DFLAG_HAS_DATA;
        (p.data_abs_off, p.data_len_raw)
    } else {
        (0, 0)
    };

    let task_hash = if (rec_flags & DFLAG_HAS_HASH) != 0 {
        flags |= DFLAG_HAS_HASH;
        rec_hash
    } else if let Some(p) = prev_live
        && (p.flags & DFLAG_HAS_HASH) != 0
    {
        flags |= DFLAG_HAS_HASH;
        p.task_hash
    } else {
        0
    };

    DeltaTaskLoc {
        flags,
        task_hash,
        meta_abs_off,
        meta_len_raw,
        data_abs_off,
        data_len_raw,
    }
}
