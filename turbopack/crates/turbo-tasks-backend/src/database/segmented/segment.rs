//! Fixed-range dense `TaskId` segment files (`seg-{seg:04x}-{gen:08x}.{meta,data}`).
//!
//! Each segment covers `SEGMENT_TASKS` (262,144) consecutive persistent `TaskId`s split into
//! `8,192` compressed blocks of `32` tasks.
//!
//! Long-horizon sparsity properties (for monotonic `TaskId`s under GC):
//! - Completely empty segments emit no file (`write_segment` returns `Ok(None)`), letting the
//!   manifest drop obsolete segments cleanly.
//! - The block index uses a 1 KiB presence bitmap (`[u64; 128]`) + packed 16-byte entries for
//!   non-empty blocks only, with O(1) popcount rank lookup. A 1%-live segment uses ~2.5 KiB instead
//!   of 128 KiB.
//! - `SegmentFile::open` reads only the header + sparse index and closes the file descriptor; the
//!   underlying [`FileReader`] is opened lazily on first read so hundreds of cold segments consume
//!   zero file descriptors at startup.

use std::{
    fs::{self, File},
    io::{BufWriter, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};

use anyhow::{Result, anyhow};
use quick_cache::sync::GuardResult;
use rayon::prelude::*;
use rustc_hash::{FxBuildHasher, FxHashMap};
use turbo_tasks::TaskId;

use crate::{
    backend::{SpecificTaskDataCategory, storage_schema::TaskStorage},
    database::segmented::{
        compression::{
            BLOCK_HAS_LARGE_FLAG, BLOCK_LEN_MASK, compress_zstd_blob, crc32, decompress_blob,
        },
        delta::PendingPayload,
        io::{FileReader, read_u32_le, read_u64_le},
    },
};

pub(crate) const BLOCK_TASKS: usize = 32;
pub(crate) const SEGMENT_BLOCKS: usize = 8_192;
pub(crate) const SEGMENT_TASKS: usize = BLOCK_TASKS * SEGMENT_BLOCKS; // 262,144
pub(crate) const MAX_INLINE_VALUE_SIZE: usize = 4096;

const BITMAP_WORDS: usize = SEGMENT_BLOCKS / 64; // 128
const BITMAP_BYTES: usize = BITMAP_WORDS * 8; // 1024

const SEG_MAGIC: &[u8; 8] = b"TSEG0002";
const SEG_HEADER_SIZE: usize = 64;
const BLOCK_INDEX_ENTRY_SIZE: usize = 16; // u64 rel_off + u32 len_raw + u32 crc32
const LARGE_PTR_SIZE: usize = 16; // u64 rel_off + u32 len_raw + u32 crc32

pub(crate) const META_BLOCK_CACHE_BYTES: u64 = 64 * 1024 * 1024;
pub(crate) const DATA_BLOCK_CACHE_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SegmentKind {
    Meta,
    Data,
}

impl SegmentKind {
    pub(crate) fn ext(self) -> &'static str {
        match self {
            Self::Meta => "meta",
            Self::Data => "data",
        }
    }
}

pub(crate) fn segment_file_name(seg_id: u32, generation: u32, kind: SegmentKind) -> String {
    format!("seg-{seg_id:04x}-{generation:08x}.{}", kind.ext())
}

#[inline]
pub(crate) fn task_id_to_seg(raw_id: u32) -> (u32, usize) {
    let zero_based = (raw_id - 1) as usize;
    (
        (zero_based / SEGMENT_TASKS) as u32,
        zero_based % SEGMENT_TASKS,
    )
}

#[derive(Clone)]
pub(crate) struct BlockWeighter;

impl quick_cache::Weighter<(u32, u32, u16), Arc<[u8]>> for BlockWeighter {
    fn weight(&self, _key: &(u32, u32, u16), val: &Arc<[u8]>) -> u64 {
        (val.len() as u64) + 64
    }
}

pub(crate) type BlockCache =
    quick_cache::sync::Cache<(u32, u32, u16), Arc<[u8]>, BlockWeighter, FxBuildHasher>;

pub(crate) fn new_block_cache(max_bytes: u64) -> BlockCache {
    quick_cache::sync::Cache::with(
        16_384,
        max_bytes,
        BlockWeighter,
        FxBuildHasher,
        quick_cache::sync::DefaultLifecycle::default(),
    )
}

enum BlockSlotRef<'a> {
    Absent,
    Inline(&'a [u8]),
    Large {
        rel_off: u64,
        len_raw: u32,
        expected_crc: u32,
    },
}

#[inline]
fn slot_from_block(block: &[u8], slot_in_block: usize) -> Result<BlockSlotRef<'_>> {
    if block.len() < 16 {
        return Err(anyhow!("corrupt block header (len={})", block.len()));
    }
    let count = read_u32_le(block, 0) as usize;
    if slot_in_block >= count {
        return Ok(BlockSlotRef::Absent);
    }
    let present_mask = read_u32_le(block, 4);
    if (present_mask & (1u32 << slot_in_block)) == 0 {
        return Ok(BlockSlotRef::Absent);
    }
    let large_mask = read_u32_le(block, 8);
    let header_len = 12 + (count + 1) * 4;
    if header_len > block.len() {
        return Err(anyhow!("corrupt block offset table"));
    }
    let start = read_u32_le(block, 12 + slot_in_block * 4) as usize;
    let end = read_u32_le(block, 12 + (slot_in_block + 1) * 4) as usize;
    if end < start || end > block.len() {
        return Err(anyhow!("corrupt block slot bounds ({start}..{end})"));
    }
    let slice = &block[start..end];
    if (large_mask & (1u32 << slot_in_block)) != 0 {
        if slice.len() != LARGE_PTR_SIZE {
            return Err(anyhow!("corrupt large blob pointer len={}", slice.len()));
        }
        Ok(BlockSlotRef::Large {
            rel_off: read_u64_le(slice, 0),
            len_raw: read_u32_le(slice, 8),
            expected_crc: read_u32_le(slice, 12),
        })
    } else {
        Ok(BlockSlotRef::Inline(slice))
    }
}

pub(crate) struct SegmentFile {
    pub(crate) seg_id: u32,
    pub(crate) generation: u32,
    pub(crate) num_slots: usize,
    pub(crate) num_blocks: usize,
    blobs_off: u64,
    file_len: u64,
    path: PathBuf,
    /// Presence bitmap over `0..SEGMENT_BLOCKS` + cumulative popcount prefix for O(1) rank lookup.
    bitmap: Box<[u64; BITMAP_WORDS]>,
    bitmap_prefix: Box<[u16; BITMAP_WORDS]>,
    /// Packed `present_blocks * 16` bytes: only non-empty blocks are stored.
    packed_index: Box<[u8]>,
    /// Lazily opened on first actual data read so idle segments hold zero open file descriptors.
    reader: OnceLock<FileReader>,
    delete_on_drop: AtomicBool,
}

impl SegmentFile {
    pub(crate) fn open(
        dir: &Path,
        seg_id: u32,
        generation: u32,
        kind: SegmentKind,
    ) -> Result<Self> {
        let path = dir.join(segment_file_name(seg_id, generation, kind));
        let tmp_reader = FileReader::open(&path)?;
        let file_len = tmp_reader.len();
        let hdr = tmp_reader.read_range(0, SEG_HEADER_SIZE)?;
        if &hdr[0..8] != SEG_MAGIC {
            return Err(tmp_reader.unreadable(anyhow!("invalid segment magic")));
        }
        let stored_seg_id = read_u32_le(&hdr, 8);
        if stored_seg_id != seg_id {
            return Err(tmp_reader.unreadable(anyhow!(
                "segment id mismatch: expected {seg_id}, got {stored_seg_id}"
            )));
        }
        let num_slots = read_u32_le(&hdr, 12) as usize;
        let num_blocks = read_u32_le(&hdr, 16) as usize;
        let present_blocks = read_u32_le(&hdr, 20) as usize;
        let block_index_off = read_u64_le(&hdr, 24);
        let blobs_off = read_u64_le(&hdr, 32);
        let index_crc = read_u32_le(&hdr, 40);

        if num_slots > SEGMENT_TASKS || num_blocks > SEGMENT_BLOCKS || present_blocks > num_blocks {
            return Err(tmp_reader.unreadable(anyhow!(
                "invalid segment counts ({num_slots}/{num_blocks}/{present_blocks})"
            )));
        }
        let index_total_len = BITMAP_BYTES + present_blocks * BLOCK_INDEX_ENTRY_SIZE;
        let index_raw = tmp_reader.read_range(block_index_off, index_total_len)?;
        let actual_crc = crc32(&index_raw);
        if actual_crc != index_crc {
            return Err(tmp_reader.unreadable(anyhow!(
                "segment index CRC mismatch: expected {index_crc:#x}, got {actual_crc:#x}"
            )));
        }

        let mut bitmap = Box::new([0u64; BITMAP_WORDS]);
        let mut bitmap_prefix = Box::new([0u16; BITMAP_WORDS]);
        let mut acc = 0usize;
        for w in 0..BITMAP_WORDS {
            let word = read_u64_le(&index_raw, w * 8);
            bitmap[w] = word;
            bitmap_prefix[w] = acc as u16;
            acc += word.count_ones() as usize;
        }
        if acc != present_blocks {
            return Err(tmp_reader.unreadable(anyhow!(
                "segment bitmap popcount mismatch: expected {present_blocks}, got {acc}"
            )));
        }
        let packed_index = index_raw[BITMAP_BYTES..].to_vec().into_boxed_slice();
        // Close `tmp_reader` immediately; `self.reader` opens lazily on first actual read.
        drop(tmp_reader);

        Ok(Self {
            seg_id,
            generation,
            num_slots,
            num_blocks,
            blobs_off,
            file_len,
            path,
            bitmap,
            bitmap_prefix,
            packed_index,
            reader: OnceLock::new(),
            delete_on_drop: AtomicBool::new(false),
        })
    }

    #[inline]
    fn get_reader(&self) -> Result<&FileReader> {
        if let Some(r) = self.reader.get() {
            return Ok(r);
        }
        let opened = FileReader::open(&self.path)?;
        let _ = self.reader.set(opened);
        Ok(self.reader.get().unwrap())
    }

    pub(crate) fn mark_delete_on_drop(&self) {
        self.delete_on_drop.store(true, Ordering::Release);
    }

    pub(crate) fn file_bytes(&self) -> u64 {
        self.file_len
    }

    /// O(1) sparse block lookup via 1 KiB presence bitmap + popcount rank.
    #[inline]
    fn block_meta(&self, block_idx: usize) -> (u64, u32, u32) {
        if block_idx >= self.num_blocks {
            return (0, 0, 0);
        }
        let word_idx = block_idx >> 6;
        let bit = block_idx & 63;
        let word = self.bitmap[word_idx];
        if (word & (1u64 << bit)) == 0 {
            return (0, 0, 0);
        }
        let mask = (1u64 << bit) - 1;
        let rank = (self.bitmap_prefix[word_idx] as usize) + (word & mask).count_ones() as usize;
        let off = rank * BLOCK_INDEX_ENTRY_SIZE;
        (
            read_u64_le(&self.packed_index, off),
            read_u32_le(&self.packed_index, off + 8),
            read_u32_le(&self.packed_index, off + 12),
        )
    }

    fn read_raw_blob_verified(
        &self,
        rel_off: u64,
        len_raw: u32,
        expected_crc: u32,
    ) -> Result<Vec<u8>> {
        let len = (len_raw & BLOCK_LEN_MASK) as usize;
        if len == 0 {
            return Ok(Vec::new());
        }
        let reader = self.get_reader()?;
        let abs_off = self
            .blobs_off
            .checked_add(rel_off)
            .ok_or_else(|| reader.unreadable(anyhow!("blob offset overflow")))?;
        let raw = reader.read_range(abs_off, len)?;
        let actual_crc = crc32(&raw);
        if actual_crc != expected_crc {
            return Err(reader.unreadable(anyhow!(
                "blob CRC mismatch at off={abs_off}: expected {expected_crc:#x}, got \
                 {actual_crc:#x}"
            )));
        }
        Ok(raw)
    }

    fn decompress_block_uncached(&self, block_idx: usize) -> Result<Option<Vec<u8>>> {
        let (rel_off, len_raw, expected_crc) = self.block_meta(block_idx);
        let len = (len_raw & BLOCK_LEN_MASK) as usize;
        if len == 0 {
            return Ok(None);
        }
        let raw = self.read_raw_blob_verified(rel_off, len_raw, expected_crc)?;
        let reader = self.get_reader()?;
        let decompressed = decompress_blob(&raw, len_raw)
            .ok_or_else(|| reader.unreadable(anyhow!("failed to decompress block {block_idx}")))?;
        Ok(Some(decompressed))
    }

    pub(crate) fn decompress_block_cached(
        &self,
        block_idx: usize,
        cache: &BlockCache,
    ) -> Result<Option<Arc<[u8]>>> {
        let (_, len_raw, _) = self.block_meta(block_idx);
        if (len_raw & BLOCK_LEN_MASK) == 0 {
            return Ok(None);
        }
        let key = (self.seg_id, self.generation, block_idx as u16);
        match cache.get_value_or_guard(&key, None) {
            GuardResult::Value(block) => Ok(Some(block)),
            GuardResult::Guard(guard) => {
                let Some(raw) = self.decompress_block_uncached(block_idx)? else {
                    return Ok(None);
                };
                let arc: Arc<[u8]> = Arc::from(raw);
                let _ = guard.insert(arc.clone());
                Ok(Some(arc))
            }
            GuardResult::Timeout => unreachable!("no timeout passed"),
        }
    }

    pub(crate) fn lookup_slot_decoded(
        &self,
        local_idx: usize,
        category: SpecificTaskDataCategory,
        cache: &BlockCache,
    ) -> Result<Option<TaskStorage>> {
        if local_idx >= self.num_slots {
            return Ok(None);
        }
        let block_idx = local_idx / BLOCK_TASKS;
        let slot_in_block = local_idx % BLOCK_TASKS;
        let Some(block) = self.decompress_block_cached(block_idx, cache)? else {
            return Ok(None);
        };
        self.decode_slot_from_block(&block, slot_in_block, category)
    }

    pub(crate) fn decode_slot_from_block(
        &self,
        block: &[u8],
        slot_in_block: usize,
        category: SpecificTaskDataCategory,
    ) -> Result<Option<TaskStorage>> {
        let slot_ref = match slot_from_block(block, slot_in_block) {
            Ok(s) => s,
            Err(e) => {
                let r = self.get_reader()?;
                return Err(r.unreadable(e));
            }
        };
        match slot_ref {
            BlockSlotRef::Absent => Ok(None),
            BlockSlotRef::Inline(bytes) => decode_task_storage(bytes, category).map(Some),
            BlockSlotRef::Large {
                rel_off,
                len_raw,
                expected_crc,
            } => {
                let raw = self.read_raw_blob_verified(rel_off, len_raw, expected_crc)?;
                let reader = self.get_reader()?;
                let decompressed = decompress_blob(&raw, len_raw).ok_or_else(|| {
                    reader.unreadable(anyhow!("failed to decompress large blob at {rel_off}"))
                })?;
                decode_task_storage(&decompressed, category).map(Some)
            }
        }
    }
}

impl Drop for SegmentFile {
    fn drop(&mut self) {
        if *self.delete_on_drop.get_mut() {
            // Release the file handle before removing the file (important on Windows).
            let _ = self.reader.take();
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[inline]
pub(crate) fn decode_task_storage(
    bytes: &[u8],
    category: SpecificTaskDataCategory,
) -> Result<TaskStorage> {
    let mut storage = TaskStorage::new();
    let mut decoder = turbo_bincode::new_turbo_bincode_decoder(bytes);
    storage
        .decode(category, &mut decoder)
        .map_err(|e| anyhow!("Failed to decode {category:?}: {e:?}"))?;
    Ok(storage)
}

pub(crate) enum SegmentSlotUpdate {
    Absent,
    Payload(PendingPayload),
    DeltaRaw { abs_off: u64, len_raw: u32 },
}

pub(crate) enum SegmentUpdates {
    Sparse(FxHashMap<u32, SegmentSlotUpdate>),
    Dense(Vec<Option<SegmentSlotUpdate>>),
}

impl SegmentUpdates {
    pub(crate) fn from_entries(num_slots: usize, entries: Vec<(u32, SegmentSlotUpdate)>) -> Self {
        if entries.len() > 16_384 {
            let mut v: Vec<Option<SegmentSlotUpdate>> = (0..num_slots).map(|_| None).collect();
            for (idx, upd) in entries {
                let i = idx as usize;
                if i < num_slots {
                    v[i] = Some(upd);
                }
            }
            Self::Dense(v)
        } else {
            let mut m = FxHashMap::with_capacity_and_hasher(entries.len(), FxBuildHasher);
            for (idx, upd) in entries {
                m.insert(idx, upd);
            }
            Self::Sparse(m)
        }
    }

    #[inline]
    fn get(&self, local_idx: usize) -> Option<&SegmentSlotUpdate> {
        match self {
            Self::Sparse(m) => m.get(&(local_idx as u32)),
            Self::Dense(v) => v.get(local_idx).and_then(|o| o.as_ref()),
        }
    }

    #[inline]
    fn contains_key(&self, local_idx: usize) -> bool {
        self.get(local_idx).is_some()
    }
}

/// Writes a new segment file (`seg-{seg_id}-{new_gen}.{meta,data}`) directly in a single streaming
/// pass with zero temp-file copies, copying untouched blocks and untouched `>4 KiB` large blobs
/// raw via `pread` without decompressing.
///
/// Returns `Ok(None)` without leaving any file on disk if all slots in the segment are empty
/// (e.g. after GC sweeps all tasks in an old segment).
#[allow(clippy::too_many_arguments)]
pub(crate) fn write_segment(
    dir: &Path,
    seg_id: u32,
    new_gen: u32,
    kind: SegmentKind,
    num_slots: usize,
    old_seg: Option<&SegmentFile>,
    updates: &SegmentUpdates,
    delta_reader: Option<&FileReader>,
) -> Result<Option<(SegmentFile, u64)>> {
    debug_assert!(num_slots <= SEGMENT_TASKS);
    let num_blocks = num_slots.div_ceil(BLOCK_TASKS);

    let final_path = dir.join(segment_file_name(seg_id, new_gen, kind));
    let tmp_path = dir.join(format!("seg-{seg_id:04x}-{new_gen:08x}.{}.tmp", kind.ext()));
    let bytes_written: u64;
    let mut present_blocks: usize = 0;

    {
        let mut w = BufWriter::with_capacity(512 * 1024, File::create(&tmp_path)?);
        w.write_all(&[0u8; SEG_HEADER_SIZE])?;

        let blobs_off = SEG_HEADER_SIZE as u64;
        let mut cur_rel_off = 0u64;
        let mut bitmap = [0u64; BITMAP_WORDS];
        let mut packed_entries = Vec::new();

        const BATCH_BLOCKS: usize = 32;
        for batch_start in (0..num_blocks).step_by(BATCH_BLOCKS) {
            let batch_end = (batch_start + BATCH_BLOCKS).min(num_blocks);

            struct BuiltBlock {
                block_idx: usize,
                large_blobs: Vec<(usize, Vec<u8>, u32, u32)>,
                small_block: BuiltSmallBlock,
            }

            enum BuiltSmallBlock {
                Empty,
                RawCompressed(Vec<u8>, u32, u32),
                UncompressedWithLarge { buf: Vec<u8>, count: usize },
            }

            let built: Result<Vec<BuiltBlock>> = (batch_start..batch_end)
                .into_par_iter()
                .map(|block_idx| -> Result<BuiltBlock> {
                    let first_local = block_idx * BLOCK_TASKS;
                    let count = (num_slots - first_local).min(BLOCK_TASKS);

                    let mut any_update = false;
                    for i in 0..count {
                        if updates.contains_key(first_local + i) {
                            any_update = true;
                            break;
                        }
                    }

                    // Fast path: untouched block in `old_seg` with no spilled large blobs -> copy
                    // raw compressed bytes via `pread`!
                    let can_reuse_old_block = old_seg.is_some_and(|old| {
                        block_idx < old.num_blocks
                            && (block_idx + 1 < old.num_blocks || old.num_slots == num_slots)
                    });
                    if !any_update && can_reuse_old_block {
                        let old = old_seg.unwrap();
                        let (old_rel_off, old_len_raw, old_crc) = old.block_meta(block_idx);
                        if (old_len_raw & BLOCK_LEN_MASK) == 0 {
                            return Ok(BuiltBlock {
                                block_idx,
                                large_blobs: Vec::new(),
                                small_block: BuiltSmallBlock::Empty,
                            });
                        }
                        if (old_len_raw & BLOCK_HAS_LARGE_FLAG) == 0 {
                            let raw =
                                old.read_raw_blob_verified(old_rel_off, old_len_raw, old_crc)?;
                            return Ok(BuiltBlock {
                                block_idx,
                                large_blobs: Vec::new(),
                                small_block: BuiltSmallBlock::RawCompressed(
                                    raw,
                                    old_len_raw,
                                    old_crc,
                                ),
                            });
                        }
                    }

                    let old_block = match old_seg {
                        Some(old) if block_idx < old.num_blocks => {
                            old.decompress_block_uncached(block_idx)?
                        }
                        _ => None,
                    };

                    let header_bytes = 12 + (count + 1) * 4;
                    let mut buf = vec![0u8; header_bytes];
                    buf[0..4].copy_from_slice(&(count as u32).to_le_bytes());
                    let mut present_mask = 0u32;
                    let mut large_mask = 0u32;
                    let mut lens = Vec::with_capacity(count);
                    let mut large_blobs: Vec<(usize, Vec<u8>, u32, u32)> = Vec::new();

                    for i in 0..count {
                        let local_idx = first_local + i;
                        if let Some(upd) = updates.get(local_idx) {
                            match upd {
                                SegmentSlotUpdate::Absent => {
                                    lens.push(0u32);
                                }
                                SegmentSlotUpdate::Payload(payload) => {
                                    present_mask |= 1u32 << i;
                                    match payload {
                                        PendingPayload::Small(bytes) => {
                                            buf.extend_from_slice(bytes);
                                            lens.push(bytes.len() as u32);
                                        }
                                        PendingPayload::Compressed {
                                            bytes,
                                            len_raw,
                                            is_large,
                                        } => {
                                            if *is_large {
                                                large_mask |= 1u32 << i;
                                                let c = crc32(bytes);
                                                large_blobs.push((i, bytes.to_vec(), *len_raw, c));
                                                buf.extend_from_slice(&[0u8; 8]);
                                                buf.extend_from_slice(&len_raw.to_le_bytes());
                                                buf.extend_from_slice(&c.to_le_bytes());
                                                lens.push(LARGE_PTR_SIZE as u32);
                                            } else {
                                                let raw = if (*len_raw & BLOCK_LEN_MASK) == 0 {
                                                    Vec::new()
                                                } else {
                                                    decompress_blob(bytes, *len_raw).ok_or_else(
                                                        || anyhow!("failed to decode small blob"),
                                                    )?
                                                };
                                                buf.extend_from_slice(&raw);
                                                lens.push(raw.len() as u32);
                                            }
                                        }
                                    }
                                }
                                SegmentSlotUpdate::DeltaRaw { abs_off, len_raw } => {
                                    present_mask |= 1u32 << i;
                                    let len = (*len_raw & BLOCK_LEN_MASK) as usize;
                                    if len == 0 {
                                        lens.push(0u32);
                                    } else {
                                        let dr = delta_reader.ok_or_else(|| {
                                            anyhow!("missing delta reader for DeltaRaw")
                                        })?;
                                        let raw_comp = dr.read_range(*abs_off, len)?;
                                        let raw_uncompressed = decompress_blob(&raw_comp, *len_raw)
                                            .ok_or_else(|| {
                                                dr.unreadable(anyhow!(
                                                    "failed to decompress delta blob at {abs_off}"
                                                ))
                                            })?;
                                        if raw_uncompressed.len() > MAX_INLINE_VALUE_SIZE {
                                            large_mask |= 1u32 << i;
                                            let c = crc32(&raw_comp);
                                            large_blobs.push((i, raw_comp, *len_raw, c));
                                            buf.extend_from_slice(&[0u8; 8]);
                                            buf.extend_from_slice(&len_raw.to_le_bytes());
                                            buf.extend_from_slice(&c.to_le_bytes());
                                            lens.push(LARGE_PTR_SIZE as u32);
                                        } else {
                                            buf.extend_from_slice(&raw_uncompressed);
                                            lens.push(raw_uncompressed.len() as u32);
                                        }
                                    }
                                }
                            }
                        } else if let Some(ref ob) = old_block {
                            let old = old_seg.unwrap();
                            let slot_ref = match slot_from_block(ob, i) {
                                Ok(s) => s,
                                Err(e) => return Err(old.get_reader()?.unreadable(e)),
                            };
                            match slot_ref {
                                BlockSlotRef::Absent => lens.push(0u32),
                                BlockSlotRef::Inline(bytes) => {
                                    present_mask |= 1u32 << i;
                                    buf.extend_from_slice(bytes);
                                    lens.push(bytes.len() as u32);
                                }
                                BlockSlotRef::Large {
                                    rel_off,
                                    len_raw,
                                    expected_crc,
                                } => {
                                    present_mask |= 1u32 << i;
                                    large_mask |= 1u32 << i;
                                    let raw_comp =
                                        old.read_raw_blob_verified(rel_off, len_raw, expected_crc)?;
                                    large_blobs.push((i, raw_comp, len_raw, expected_crc));
                                    buf.extend_from_slice(&[0u8; 8]);
                                    buf.extend_from_slice(&len_raw.to_le_bytes());
                                    buf.extend_from_slice(&expected_crc.to_le_bytes());
                                    lens.push(LARGE_PTR_SIZE as u32);
                                }
                            }
                        } else {
                            lens.push(0u32);
                        }
                    }

                    if present_mask == 0 {
                        return Ok(BuiltBlock {
                            block_idx,
                            large_blobs: Vec::new(),
                            small_block: BuiltSmallBlock::Empty,
                        });
                    }

                    buf[4..8].copy_from_slice(&present_mask.to_le_bytes());
                    buf[8..12].copy_from_slice(&large_mask.to_le_bytes());
                    let mut cur = header_bytes as u32;
                    buf[12..16].copy_from_slice(&cur.to_le_bytes());
                    for (i, &l) in lens.iter().enumerate() {
                        cur = cur.saturating_add(l);
                        let off = 12 + (i + 1) * 4;
                        buf[off..off + 4].copy_from_slice(&cur.to_le_bytes());
                    }

                    if large_blobs.is_empty() {
                        let (comp, lr) = compress_zstd_blob(&buf);
                        let c = crc32(&comp);
                        Ok(BuiltBlock {
                            block_idx,
                            large_blobs,
                            small_block: BuiltSmallBlock::RawCompressed(comp, lr, c),
                        })
                    } else {
                        Ok(BuiltBlock {
                            block_idx,
                            large_blobs,
                            small_block: BuiltSmallBlock::UncompressedWithLarge { buf, count },
                        })
                    }
                })
                .collect();

            for block in built? {
                match block.small_block {
                    BuiltSmallBlock::Empty => {}
                    BuiltSmallBlock::RawCompressed(comp, lr, c) => {
                        let rel_off = cur_rel_off;
                        w.write_all(&comp)?;
                        cur_rel_off += comp.len() as u64;
                        bitmap[block.block_idx >> 6] |= 1u64 << (block.block_idx & 63);
                        present_blocks += 1;
                        packed_entries.extend_from_slice(&rel_off.to_le_bytes());
                        packed_entries.extend_from_slice(&lr.to_le_bytes());
                        packed_entries.extend_from_slice(&c.to_le_bytes());
                    }
                    BuiltSmallBlock::UncompressedWithLarge { mut buf, count } => {
                        debug_assert_eq!(read_u32_le(&buf, 0) as usize, count);
                        for (slot_i, comp, _lr, _c) in block.large_blobs {
                            let blob_rel_off = cur_rel_off;
                            w.write_all(&comp)?;
                            cur_rel_off += comp.len() as u64;
                            let slot_start = read_u32_le(&buf, 12 + slot_i * 4) as usize;
                            buf[slot_start..slot_start + 8]
                                .copy_from_slice(&blob_rel_off.to_le_bytes());
                        }
                        let (comp, lr) = compress_zstd_blob(&buf);
                        let lr = lr | BLOCK_HAS_LARGE_FLAG;
                        let c = crc32(&comp);
                        let rel_off = cur_rel_off;
                        w.write_all(&comp)?;
                        cur_rel_off += comp.len() as u64;
                        bitmap[block.block_idx >> 6] |= 1u64 << (block.block_idx & 63);
                        present_blocks += 1;
                        packed_entries.extend_from_slice(&rel_off.to_le_bytes());
                        packed_entries.extend_from_slice(&lr.to_le_bytes());
                        packed_entries.extend_from_slice(&c.to_le_bytes());
                    }
                }
            }
        }

        if present_blocks == 0 {
            drop(w);
            let _ = fs::remove_file(&tmp_path);
            return Ok(None);
        }

        let mut index_bytes = Vec::with_capacity(BITMAP_BYTES + packed_entries.len());
        for &word in &bitmap {
            index_bytes.extend_from_slice(&word.to_le_bytes());
        }
        index_bytes.extend_from_slice(&packed_entries);

        let block_index_off = blobs_off + cur_rel_off;
        let index_crc = crc32(&index_bytes);
        w.write_all(&index_bytes)?;
        bytes_written = block_index_off + index_bytes.len() as u64;
        w.flush()?;

        w.seek(SeekFrom::Start(0))?;
        let mut hdr = [0u8; SEG_HEADER_SIZE];
        hdr[0..8].copy_from_slice(SEG_MAGIC);
        hdr[8..12].copy_from_slice(&seg_id.to_le_bytes());
        hdr[12..16].copy_from_slice(&(num_slots as u32).to_le_bytes());
        hdr[16..20].copy_from_slice(&(num_blocks as u32).to_le_bytes());
        hdr[20..24].copy_from_slice(&(present_blocks as u32).to_le_bytes());
        hdr[24..32].copy_from_slice(&block_index_off.to_le_bytes());
        hdr[32..40].copy_from_slice(&blobs_off.to_le_bytes());
        hdr[40..44].copy_from_slice(&index_crc.to_le_bytes());
        w.write_all(&hdr)?;
        w.flush()?;
        w.into_inner()?.sync_data()?;
    }

    fs::rename(&tmp_path, &final_path)?;
    let opened = SegmentFile::open(dir, seg_id, new_gen, kind)?;
    Ok(Some((opened, bytes_written)))
}

#[inline]
#[allow(dead_code)]
pub(crate) fn seg_to_task_id(seg_id: u32, local_idx: usize) -> Option<TaskId> {
    let raw = (seg_id as usize) * SEGMENT_TASKS + local_idx + 1;
    u32::try_from(raw).ok().and_then(TaskId::new)
}
