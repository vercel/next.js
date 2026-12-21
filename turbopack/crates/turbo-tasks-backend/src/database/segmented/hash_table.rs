//! 16-way sharded open-addressed packed-tag `TaskCache` hash table.
//!
//! Each shard file (`ht-{shard:02x}-{gen:08x}.bin`) holds entries whose top 4 hash bits equal
//! `shard`. Each slot is a single `u64` packing `(33-bit tag << 31) | (31-bit TaskId)`, supporting
//! the full persistent `TaskId` range (`1..TRANSIENT_TASK_BIT`) with 8 bytes/entry.

use std::{
    fs::File,
    io::{BufWriter, Write},
    path::Path,
    sync::OnceLock,
};

use anyhow::{Result, anyhow};
use rustc_hash::FxHashSet;
use smallvec::SmallVec;
use turbo_tasks::TaskId;

use crate::database::segmented::{
    compression::crc32,
    io::{FileReader, read_u32_le, read_u64_le},
};

pub(crate) const HT_SHARDS: usize = 16;
const HT_MAGIC: &[u8; 8] = b"TTHT0001";
const HT_HEADER_SIZE: usize = 32;

const HT_ID_BITS: u32 = 31;
const HT_ID_MASK: u64 = (1u64 << HT_ID_BITS) - 1;
const HT_TAG_MASK: u64 = (1u64 << (64 - HT_ID_BITS)) - 1;

#[inline]
pub(crate) fn ht_shard_index(task_hash: u64) -> usize {
    (task_hash >> 60) as usize
}

/// 33-bit tag taken from bits `27..60` (disjoint from the top 4 shard-selection bits).
#[inline]
fn ht_tag(task_hash: u64) -> u64 {
    (task_hash >> 27) & HT_TAG_MASK
}

#[inline]
fn ht_bucket(tag: u64, cap: usize) -> usize {
    let mixed = tag.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    ((mixed as u128 * cap as u128) >> 64) as usize
}

#[inline]
fn ht_pack(tag: u64, raw_id: u32) -> u64 {
    (tag << HT_ID_BITS) | ((raw_id as u64) & HT_ID_MASK)
}

pub(crate) fn ht_file_name(shard: usize, generation: u32) -> String {
    format!("ht-{shard:02x}-{generation:08x}.bin")
}

pub(crate) struct HashTableShard {
    cap: usize,
    entry_count: usize,
    table_crc32: u32,
    reader: FileReader,
    /// Lazily loaded and CRC-verified on first lookup (~2.5 MiB per shard on a 4M-task build) so
    /// probes run in O(1) with zero per-lookup syscalls while keeping open() instant.
    table_cache: OnceLock<Vec<u8>>,
}

impl HashTableShard {
    pub(crate) fn open(dir: &Path, shard: usize, generation: u32) -> Result<Self> {
        let path = dir.join(ht_file_name(shard, generation));
        let reader = FileReader::open(&path)?;
        let hdr = reader.read_range(0, HT_HEADER_SIZE)?;
        if &hdr[0..8] != HT_MAGIC {
            return Err(reader.unreadable(anyhow!("invalid HT shard magic")));
        }
        let stored_shard = read_u32_le(&hdr, 8) as usize;
        if stored_shard != shard {
            return Err(reader.unreadable(anyhow!(
                "HT shard mismatch: expected {shard}, found {stored_shard}"
            )));
        }
        let entry_count = read_u32_le(&hdr, 12) as usize;
        let cap = read_u32_le(&hdr, 16) as usize;
        let table_crc32 = read_u32_le(&hdr, 20);
        let expected_len = (HT_HEADER_SIZE as u64)
            .checked_add((cap as u64).saturating_mul(8))
            .ok_or_else(|| reader.unreadable(anyhow!("HT size overflow")))?;
        if reader.len() != expected_len {
            return Err(reader.unreadable(anyhow!(
                "HT shard length mismatch: expected {expected_len}, found {}",
                reader.len()
            )));
        }
        Ok(Self {
            cap,
            entry_count,
            table_crc32,
            reader,
            table_cache: OnceLock::new(),
        })
    }

    pub(crate) fn mark_delete_on_drop(&self) {
        self.reader.mark_delete_on_drop();
    }

    pub(crate) fn file_bytes(&self) -> u64 {
        self.reader.len()
    }

    fn table_bytes(&self) -> Result<&[u8]> {
        if let Some(cached) = self.table_cache.get() {
            return Ok(cached);
        }
        let bytes = self
            .reader
            .read_range(HT_HEADER_SIZE as u64, self.cap * 8)?;
        let actual_crc = crc32(&bytes);
        if actual_crc != self.table_crc32 {
            return Err(self.reader.unreadable(anyhow!(
                "HT shard CRC mismatch: expected {:#x}, got {:#x}",
                self.table_crc32,
                actual_crc
            )));
        }
        let _ = self.table_cache.set(bytes);
        Ok(self.table_cache.get().unwrap())
    }

    pub(crate) fn lookup_candidates(&self, task_hash: u64) -> Result<SmallVec<[TaskId; 2]>> {
        let mut out = SmallVec::new();
        if self.cap == 0 || self.entry_count == 0 {
            return Ok(out);
        }
        let table = self.table_bytes()?;
        let want_tag = ht_tag(task_hash);
        let cap = self.cap;
        let mut slot = ht_bucket(want_tag, cap);
        for _ in 0..cap {
            let entry = read_u64_le(table, slot * 8);
            let stored_id = (entry & HT_ID_MASK) as u32;
            if stored_id == 0 {
                break;
            }
            if (entry >> HT_ID_BITS) == want_tag
                && let Some(tid) = TaskId::new(stored_id)
            {
                out.push(tid);
            }
            slot += 1;
            if slot == cap {
                slot = 0;
            }
        }
        Ok(out)
    }

    /// Extracts all live packed entries except any `TaskId` in `deletes`.
    fn collect_surviving(&self, deletes: &FxHashSet<TaskId>, out: &mut Vec<u64>) -> Result<()> {
        if self.cap == 0 || self.entry_count == 0 {
            return Ok(());
        }
        let table = self
            .reader
            .read_range(HT_HEADER_SIZE as u64, self.cap * 8)?;
        let actual_crc = crc32(&table);
        if actual_crc != self.table_crc32 {
            return Err(self.reader.unreadable(anyhow!(
                "HT shard CRC mismatch during compaction: expected {:#x}, got {:#x}",
                self.table_crc32,
                actual_crc
            )));
        }
        out.reserve(self.entry_count);
        for slot in 0..self.cap {
            let entry = read_u64_le(&table, slot * 8);
            let stored_id = (entry & HT_ID_MASK) as u32;
            if stored_id != 0
                && let Some(tid) = TaskId::new(stored_id)
                && !deletes.contains(&tid)
            {
                out.push(entry);
            }
        }
        Ok(())
    }
}

/// Builds and writes a new generation of HT shard `shard` by merging optional `old` entries
/// (excluding `deletes`) with `adds`. Returns `(new_shard, bytes_written)`.
pub(crate) fn write_ht_shard(
    dir: &Path,
    shard: usize,
    new_gen: u32,
    old: Option<&HashTableShard>,
    adds: &[(u64, TaskId)],
    deletes: &FxHashSet<TaskId>,
) -> Result<(HashTableShard, u64)> {
    let mut entries: Vec<u64> = Vec::with_capacity(
        old.map_or(0usize, |o| o.entry_count)
            .saturating_add(adds.len()),
    );
    if let Some(old_shard) = old {
        old_shard.collect_surviving(deletes, &mut entries)?;
    }
    for &(hash, tid) in adds {
        entries.push(ht_pack(ht_tag(hash), *tid));
    }

    let entry_count = entries.len();
    let cap = if entry_count == 0 {
        0
    } else {
        ((entry_count * 100) / 82 + 1).max(16)
    };
    let mut table = vec![0u64; cap];
    for packed in entries {
        let tag = packed >> HT_ID_BITS;
        let mut s = ht_bucket(tag, cap);
        while (table[s] & HT_ID_MASK) != 0 {
            s += 1;
            if s == cap {
                s = 0;
            }
        }
        table[s] = packed;
    }

    let mut table_bytes = Vec::with_capacity(cap * 8);
    for &entry in &table {
        table_bytes.extend_from_slice(&entry.to_le_bytes());
    }
    let table_crc = crc32(&table_bytes);

    let final_path = dir.join(ht_file_name(shard, new_gen));
    let tmp_path = dir.join(format!("ht-{shard:02x}-{new_gen:08x}.tmp"));
    {
        let mut w = BufWriter::with_capacity(256 * 1024, File::create(&tmp_path)?);
        let mut hdr = [0u8; HT_HEADER_SIZE];
        hdr[0..8].copy_from_slice(HT_MAGIC);
        hdr[8..12].copy_from_slice(&(shard as u32).to_le_bytes());
        hdr[12..16].copy_from_slice(&(entry_count as u32).to_le_bytes());
        hdr[16..20].copy_from_slice(&(cap as u32).to_le_bytes());
        hdr[20..24].copy_from_slice(&table_crc.to_le_bytes());
        w.write_all(&hdr)?;
        w.write_all(&table_bytes)?;
        w.flush()?;
        w.into_inner()?.sync_data()?;
    }
    std::fs::rename(&tmp_path, &final_path)?;

    let bytes_written = (HT_HEADER_SIZE + table_bytes.len()) as u64;
    let opened = HashTableShard::open(dir, shard, new_gen)?;
    Ok((opened, bytes_written))
}
