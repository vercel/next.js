//! Compact encodings for a task's edge fields, selected per field with the `bincode_codec`
//! attribute of the `task_storage` schema.
//!
//! The default bincode encoding of a set writes its length and then every element at full width,
//! in whatever order the set holds them (insertion or hash order). Task ids are allocated
//! sequentially and a task's edges mostly point at tasks created around the same time, so sorted
//! ids are close together. These codecs sort the entries and write the gaps between them as
//! LEB128 varints, which about halves the edge fields of a large build.
//!
//! A codec is a module with two functions, which the macro calls instead of the bincode traits:
//! - `encode(entries, encoder) -> usize` writes the entries the macro passes (with transient ones
//!   already dropped for a `filter_transient` field) and returns how many it wrote, so the macro
//!   can omit a lazy field that ended up empty. Writing to a [`TurboBincodeEncoder`] can't fail, so
//!   neither can a codec.
//! - `decode(decoder) -> Result<Field, DecodeError>` reads them back into the field's type.

use std::collections::hash_map::Entry;

use bincode::{Decode, de::Decoder, error::DecodeError};
use rustc_hash::FxHashMap;
use smallvec::SmallVec;
use turbo_bincode::{TurboBincodeEncoder, leb128};
use turbo_tasks::{CellId, CellKey, TaskId, ValueTypeId};

use crate::{backend::counter_map::CounterValue, data::CellRef};

/// Entries sorted on the stack before they are written; larger sets spill to the heap. In a cold
/// build of a large app (vercel-site), 96-99% of the sets of each edge field have at most 16
/// entries, which is 64 bytes of ids or 128 bytes of (id, count) pairs or cell refs.
const SORT_INLINE: usize = 16;

/// Writes `len` sorted, distinct ids: the length, the first id, then each gap to the previous id
/// minus one (ids are distinct, so a gap is at least one).
fn encode_sorted_ids(
    ids: impl ExactSizeIterator<Item = u32>,
    encoder: &mut TurboBincodeEncoder<'_>,
) {
    encode_count(encoder, ids.len());
    let mut prev: Option<u32> = None;
    for id in ids {
        let value = match prev {
            None => id,
            Some(prev) => {
                debug_assert!(id > prev, "ids must be sorted and distinct");
                id - prev - 1
            }
        };
        leb128::encode_u32(encoder, value);
        prev = Some(id);
    }
}

/// Writes a set's length, or another count of entries, as a `u32` varint. A set holds fewer than
/// `u32::MAX` entries (an `EdgeSet` stores its length as a `u32`).
fn encode_count(encoder: &mut TurboBincodeEncoder<'_>, count: usize) {
    let count = u32::try_from(count).expect("edge sets hold fewer than u32::MAX entries");
    leb128::encode_u32(encoder, count);
}

/// Reads a count written by [`encode_count`].
///
/// Decoding allocates for a set's whole length up front, like the default bincode decoding of a
/// collection. That trusts the length, which is safe because the database checksums every block
/// it reads, so a wrong length can only come from a bug in this module, not from a corrupted file.
fn decode_count<D: Decoder>(decoder: &mut D) -> Result<usize, DecodeError> {
    Ok(leb128::decode_u32(decoder)? as usize)
}

/// Reads `len` ids written by [`encode_sorted_ids`] (after its length).
fn decode_sorted_ids<D: Decoder>(
    decoder: &mut D,
    len: usize,
    mut push: impl FnMut(TaskId),
) -> Result<(), DecodeError> {
    if len == 0 {
        return Ok(());
    }
    let mut prev = leb128::decode_u32(decoder)?;
    push(TaskId::new(prev).ok_or(DecodeError::Other("zero task id"))?);
    for _ in 1..len {
        let id = prev
            .checked_add(leb128::decode_u32(decoder)?)
            .and_then(|id| id.checked_add(1))
            .ok_or(DecodeError::Other("task id gap overflows a u32"))?;
        // SAFETY: `id` is larger than the previous id, so it isn't zero.
        push(unsafe { TaskId::new_unchecked(id) });
        prev = id;
    }
    Ok(())
}

/// A set of task ids (an [`EdgeSet<TaskId>`](auto_hash_map::EdgeSet)), as sorted LEB128 gaps.
///
/// Format: `[len] [first id] [gap - 1]*`, all LEB128.
pub mod task_id_set {
    use auto_hash_map::EdgeSet;

    use super::*;

    pub fn encode<'a>(
        ids: impl Iterator<Item = &'a TaskId>,
        encoder: &mut TurboBincodeEncoder<'_>,
    ) -> usize {
        let mut sorted: SmallVec<[u32; SORT_INLINE]> = ids.map(|id| **id).collect();
        sorted.sort_unstable();
        let len = sorted.len();
        encode_sorted_ids(sorted.into_iter(), encoder);
        len
    }

    pub fn decode<const INLINE: usize, D: Decoder>(
        decoder: &mut D,
    ) -> Result<EdgeSet<TaskId, INLINE>, DecodeError> {
        let len = decode_count(decoder)?;
        // The ids are distinct, so they are pushed without a lookup into an exact allocation.
        let mut set = EdgeSet::with_capacity(len);
        decode_sorted_ids(decoder, len, |id| set.push(id))?;
        Ok(set)
    }
}

/// A counter value of a [`task_id_counter_map`].
pub trait EncodedCount: CounterValue {
    /// The count most entries have, which the encoding leaves out.
    const ONE: Self;
    /// The count as an unsigned varint value, zero only for a zero count.
    fn to_encoded(self) -> u32;
    /// The inverse of [`EncodedCount::to_encoded`]. Rejects zero: a counter map has no entries
    /// with a zero count, so none are written.
    fn from_encoded(value: u32) -> Result<Self, DecodeError>;
}

impl EncodedCount for u32 {
    const ONE: Self = 1;
    fn to_encoded(self) -> u32 {
        self
    }
    fn from_encoded(value: u32) -> Result<Self, DecodeError> {
        match value {
            0 => Err(DecodeError::Other("zero count")),
            count => Ok(count),
        }
    }
}

impl EncodedCount for i32 {
    const ONE: Self = 1;
    fn to_encoded(self) -> u32 {
        leb128::zigzag_i32(self)
    }
    fn from_encoded(value: u32) -> Result<Self, DecodeError> {
        match value {
            0 => Err(DecodeError::Other("zero count")),
            value => Ok(leb128::unzigzag_i32(value)),
        }
    }
}

/// A reference counted map of task ids (a [`CounterMap<TaskId,
/// _>`](super::counter_map::CounterMap)).
///
/// Almost all counts are 1, so only the others are written, as exceptions. Format: the keys like
/// [`task_id_set`], then `[exception count] ([index gap] [count])*`, all LEB128, where an
/// exception's index gap is its position minus the position after the previous exception, and a
/// signed count is zigzag encoded.
pub mod task_id_counter_map {
    use super::*;
    use crate::backend::counter_map::CounterMap;

    pub fn encode<'a, V: EncodedCount + 'a>(
        entries: impl Iterator<Item = (&'a TaskId, &'a V)>,
        encoder: &mut TurboBincodeEncoder<'_>,
    ) -> usize {
        // A zero count means the entry is absent. Counter maps remove such entries, but skipping
        // them here as well keeps a zero count, which the decoder rejects, off the disk.
        let mut sorted: SmallVec<[(u32, V); SORT_INLINE]> = entries
            .filter(|&(_, &v)| v.to_encoded() != 0)
            .map(|(id, &v)| (**id, v))
            .collect();
        sorted.sort_unstable_by_key(|&(id, _)| id);
        encode_sorted_ids(sorted.iter().map(|&(id, _)| id), encoder);
        let exceptions = sorted.iter().filter(|&&(_, v)| v != V::ONE).count();
        encode_count(encoder, exceptions);
        let mut next = 0;
        for (index, &(_, value)) in sorted.iter().enumerate() {
            if value != V::ONE {
                encode_count(encoder, index - next);
                leb128::encode_u32(encoder, value.to_encoded());
                next = index + 1;
            }
        }
        sorted.len()
    }

    pub fn decode<V: EncodedCount, const INLINE: usize, D: Decoder>(
        decoder: &mut D,
    ) -> Result<CounterMap<TaskId, V, INLINE>, DecodeError> {
        let len = decode_count(decoder)?;
        let mut entries: SmallVec<[(TaskId, V); SORT_INLINE]> = SmallVec::with_capacity(len);
        decode_sorted_ids(decoder, len, |id| entries.push((id, V::ONE)))?;
        let exceptions = decode_count(decoder)?;
        let mut next = 0usize;
        for _ in 0..exceptions {
            let index = next
                .checked_add(decode_count(decoder)?)
                .filter(|&index| index < len)
                .ok_or(DecodeError::Other("counter exception index out of range"))?;
            entries[index].1 = V::from_encoded(leb128::decode_u32(decoder)?)?;
            next = index + 1;
        }
        Ok(entries.into_iter().collect())
    }
}

/// Writes a sorted run of cell ids: a cell's value type as the gap to the previous cell's type,
/// then, if the type repeats, its index as the gap to the previous index (minus one, unless the
/// run may repeat cells), or else its index. The first cell is written as its type and index.
///
/// The packed `CellId` puts the type in the high bits, so it takes 5 bytes as a varint; most cells
/// written together share a type and have small indices, which this writes in 2.
#[derive(Default)]
struct CellIdWriter {
    prev: Option<CellId>,
    /// Whether the run may repeat a cell. Otherwise cells are distinct.
    repeats: bool,
}

impl CellIdWriter {
    fn write(&mut self, cell: CellId, encoder: &mut TurboBincodeEncoder<'_>) {
        let (ty, index) = (*cell.type_id(), cell.index());
        match self.prev {
            None => {
                leb128::encode_u32(encoder, ty as u32);
                leb128::encode_u32(encoder, index);
            }
            Some(prev) => {
                debug_assert!(
                    cell > prev || (self.repeats && cell == prev),
                    "cells must be sorted"
                );
                let (prev_ty, prev_index) = (*prev.type_id(), prev.index());
                leb128::encode_u32(encoder, (ty - prev_ty) as u32);
                if ty == prev_ty {
                    leb128::encode_u32(encoder, index - prev_index - !self.repeats as u32);
                } else {
                    leb128::encode_u32(encoder, index);
                }
            }
        }
        self.prev = Some(cell);
    }
}

/// Reads the cells written by a [`CellIdWriter`].
#[derive(Default)]
struct CellIdReader {
    prev: Option<CellId>,
    /// Like [`CellIdWriter::repeats`].
    repeats: bool,
}

impl CellIdReader {
    fn read<D: Decoder>(&mut self, decoder: &mut D) -> Result<CellId, DecodeError> {
        const OUT_OF_RANGE: DecodeError = DecodeError::Other("cell id out of range");
        let (ty, index) = match self.prev {
            None => (leb128::decode_u32(decoder)?, leb128::decode_u32(decoder)?),
            Some(prev) => {
                let (prev_ty, prev_index) = (*prev.type_id(), prev.index());
                let ty_gap = leb128::decode_u32(decoder)?;
                let index = leb128::decode_u32(decoder)?;
                if ty_gap == 0 {
                    let index = prev_index
                        .checked_add(index)
                        .and_then(|index| index.checked_add(!self.repeats as u32))
                        .ok_or(OUT_OF_RANGE)?;
                    (prev_ty as u32, index)
                } else {
                    (
                        (prev_ty as u32).checked_add(ty_gap).ok_or(OUT_OF_RANGE)?,
                        index,
                    )
                }
            }
        };
        if ty > CellId::MAX_VALUE_TYPE_ID as u32 || index > CellId::MAX_CELL_INDEX {
            return Err(OUT_OF_RANGE);
        }
        let type_id =
            ValueTypeId::new(ty as u16).ok_or(DecodeError::Other("zero value type id"))?;
        let cell = CellId::new(type_id, index);
        self.prev = Some(cell);
        Ok(cell)
    }
}

/// A set of cell references (an [`EdgeSet<CellRef>`](auto_hash_map::EdgeSet)), grouped by task
/// or by cell.
///
/// Large sets are a few cells read from many tasks (e.g. the same cell of every module), or many
/// cells read from a few tasks. Grouping by the repeated half writes it once per group instead of
/// once per entry. The encoder picks the grouping with fewer groups.
///
/// Format: `[len]`, then for a single entry `[task] [cell]`, and otherwise `[grouping]` (a byte:
/// 0 by task, 1 by cell) and groups until `len` entries are read:
/// - by task: `[task] [count] [cells]`, the tasks as gaps like [`task_id_set`] across groups, the
///   group's cells like a [`CellIdWriter`].
/// - by cell: `[cell] [tasks]`, the cells like one [`CellIdWriter`] across groups, the group's
///   tasks like [`task_id_set`].
pub mod cell_ref_set {
    use auto_hash_map::EdgeSet;

    use super::*;

    const BY_TASK: u8 = 0;
    const BY_CELL: u8 = 1;

    pub fn encode<'a>(
        refs: impl Iterator<Item = &'a CellRef>,
        encoder: &mut TurboBincodeEncoder<'_>,
    ) -> usize {
        let mut by_task: SmallVec<[(u32, CellId); SORT_INLINE]> =
            refs.map(|r| (*r.task, r.cell)).collect();
        let len = by_task.len();
        encode_count(encoder, len);
        if len <= 1 {
            if let Some(&(task, cell)) = by_task.first() {
                leb128::encode_u32(encoder, task);
                CellIdWriter::default().write(cell, encoder);
            }
            return len;
        }
        by_task.sort_unstable();
        let mut by_cell: SmallVec<[(CellId, u32); SORT_INLINE]> =
            by_task.iter().map(|&(task, cell)| (cell, task)).collect();
        by_cell.sort_unstable();
        let task_groups = by_task.chunk_by(|a, b| a.0 == b.0).count();
        let cell_groups = by_cell.chunk_by(|a, b| a.0 == b.0).count();
        if cell_groups < task_groups {
            bincode::enc::Encoder::writer(encoder).buffer.push(BY_CELL);
            let mut cells = CellIdWriter::default();
            for group in by_cell.chunk_by(|a, b| a.0 == b.0) {
                cells.write(group[0].0, encoder);
                encode_sorted_ids(group.iter().map(|&(_, task)| task), encoder);
            }
        } else {
            bincode::enc::Encoder::writer(encoder).buffer.push(BY_TASK);
            let mut prev_task: Option<u32> = None;
            for group in by_task.chunk_by(|a, b| a.0 == b.0) {
                let task = group[0].0;
                leb128::encode_u32(encoder, prev_task.map_or(task, |prev| task - prev - 1));
                prev_task = Some(task);
                encode_count(encoder, group.len());
                let mut cells = CellIdWriter::default();
                for &(_, cell) in group {
                    cells.write(cell, encoder);
                }
            }
        }
        len
    }

    pub fn decode<const INLINE: usize, D: Decoder>(
        decoder: &mut D,
    ) -> Result<EdgeSet<CellRef, INLINE>, DecodeError> {
        let len = decode_count(decoder)?;
        // Both groupings write each (task, cell) pair once, so the entries are distinct and are
        // pushed without a lookup into an exact allocation.
        let mut set = EdgeSet::with_capacity(len);
        if len == 1 {
            let task = decode_task_id(leb128::decode_u32(decoder)?)?;
            let cell = CellIdReader::default().read(decoder)?;
            set.push(CellRef { task, cell });
        } else if len > 1 {
            let mut read = 0;
            match u8::decode(decoder)? {
                BY_TASK => {
                    let mut prev_task: Option<u32> = None;
                    while read < len {
                        let task = next_id(prev_task, leb128::decode_u32(decoder)?)?;
                        prev_task = Some(task);
                        let count = decode_group_len(decoder, read, len)?;
                        let task = decode_task_id(task)?;
                        let mut cells = CellIdReader::default();
                        for _ in 0..count {
                            set.push(CellRef {
                                task,
                                cell: cells.read(decoder)?,
                            });
                        }
                        read += count;
                    }
                }
                BY_CELL => {
                    let mut cells = CellIdReader::default();
                    while read < len {
                        let cell = cells.read(decoder)?;
                        let count = decode_group_len(decoder, read, len)?;
                        decode_sorted_ids(decoder, count, |task| set.push(CellRef { task, cell }))?;
                        read += count;
                    }
                }
                _ => return Err(DecodeError::Other("unknown cell ref set grouping")),
            }
        }
        Ok(set)
    }
}

/// A set of keyed cell references (an [`EdgeSet<(CellRef, CellKey)>`](auto_hash_map::EdgeSet)),
/// grouped by task and cell or by cell and key.
///
/// A keyed read depends on many keys of one cell (a task looking up many entries of a map), so
/// most sets repeat a few (task, cell) pairs with many keys. A widely read cell's dependents repeat
/// a few (cell, key) pairs read from many tasks. The encoder picks the grouping with fewer groups.
/// Keys are hashes, so they are written at their fixed 4 bytes (little endian, like their bincode
/// encoding).
///
/// Format: `[len]`, then for a single entry `[task] [cell] [key]`, and otherwise `[grouping]` (a
/// byte: 0 by task and cell, 1 by cell and key) and groups until `len` entries are read:
/// - by task and cell: `[task] [cell] [count] [key]*`. The task is the gap to the previous group's
///   task (0 for the same task), the cells are a [`CellIdWriter`] that restarts when the task
///   changes, and the keys are sorted.
/// - by cell and key: `[cell] [key] [tasks]`. The cells are a [`CellIdWriter`] across groups that
///   may repeat a cell, and the group's tasks are like [`task_id_set`].
pub mod keyed_cell_ref_set {
    use auto_hash_map::EdgeSet;

    use super::*;

    const BY_TASK_CELL: u8 = 0;
    const BY_CELL_KEY: u8 = 1;

    fn write_key(encoder: &mut TurboBincodeEncoder<'_>, key: CellKey) {
        write_key_bits(encoder, key.to_bits());
    }

    fn write_key_bits(encoder: &mut TurboBincodeEncoder<'_>, bits: u32) {
        bincode::enc::Encoder::writer(encoder)
            .buffer
            .extend_from_slice(&bits.to_le_bytes());
    }

    pub fn encode<'a>(
        entries: impl Iterator<Item = &'a (CellRef, CellKey)>,
        encoder: &mut TurboBincodeEncoder<'_>,
    ) -> usize {
        let mut entries: SmallVec<[(u32, CellId, CellKey); SORT_INLINE]> =
            entries.map(|&(r, key)| (*r.task, r.cell, key)).collect();
        encode_entries(&mut entries, encoder, GROUP_WITH_HASH_MAPS_FROM)
    }

    /// Sets with at least this many entries are grouped with hash maps instead of sorting, see
    /// [`encode_entries`]. Smaller sets are cheap to sort twice, and the hash maps would cost more
    /// than they save.
    const GROUP_WITH_HASH_MAPS_FROM: usize = 1024;

    /// Encodes `entries`, `(task, cell, key)` tuples, which it may reorder.
    ///
    /// The grouping with fewer groups is written. Sorting a layout counts its groups, but the
    /// largest sets (the dependents of a cell read by every module, with tens of millions of
    /// entries) take seconds per sort, and only one layout is written. So from
    /// `group_with_hash_maps_from` entries the entries of each group are counted in a hash map
    /// per layout. Large sets have far fewer groups than entries, so the chosen layout is then
    /// written by sorting the groups, placing the entries in their groups (a counting sort), and
    /// sorting each group. Either way the grouping and the bytes are the same.
    pub(super) fn encode_entries(
        entries: &mut [(u32, CellId, CellKey)],
        encoder: &mut TurboBincodeEncoder<'_>,
        group_with_hash_maps_from: usize,
    ) -> usize {
        let len = entries.len();
        encode_count(encoder, len);
        if len <= 1 {
            if let Some(&(task, cell, key)) = entries.first() {
                leb128::encode_u32(encoder, task);
                CellIdWriter::default().write(cell, encoder);
                write_key(encoder, key);
            }
            return len;
        }
        if len >= group_with_hash_maps_from
            && let Some((layout, groups)) = count_groups(entries)
        {
            write_counted_groups(entries, layout, groups, encoder);
            return len;
        }
        entries.sort_unstable_by_key(|&entry| pack(Layout::ByTaskCell, entry));
        let task_cell_groups = entries.chunk_by(|a, b| (a.0, a.1) == (b.0, b.1)).count();
        let mut by_cell_key: SmallVec<[(u32, CellId, CellKey); SORT_INLINE]> =
            SmallVec::from_slice(entries);
        by_cell_key.sort_unstable_by_key(|&entry| pack(Layout::ByCellKey, entry));
        let cell_key_groups = by_cell_key
            .chunk_by(|a, b| (a.1, a.2) == (b.1, b.2))
            .count();
        if cell_key_groups < task_cell_groups {
            write_by_cell_key(
                by_cell_key
                    .chunk_by(|a, b| (a.1, a.2) == (b.1, b.2))
                    .map(|group| {
                        let (_, cell, key) = group[0];
                        (cell, key.to_bits(), group.iter().map(|&(task, ..)| task))
                    }),
                encoder,
            );
        } else {
            write_by_task_cell(
                entries
                    .chunk_by(|a, b| (a.0, a.1) == (b.0, b.1))
                    .map(|group| {
                        let (task, cell, _) = group[0];
                        (task, cell, group.iter().map(|&(.., key)| key.to_bits()))
                    }),
                encoder,
            );
        }
        len
    }

    /// The two ways to group a set: by (task, cell) with keys as the members of a group, or by
    /// (cell, key) with tasks as the members.
    #[derive(Clone, Copy)]
    enum Layout {
        ByTaskCell,
        ByCellKey,
    }

    /// A cell id as a `u32` with the same order: by value type, then by index.
    fn cell_bits(cell: CellId) -> u32 {
        ((*cell.type_id() as u32) << CellId::MAX_CELL_INDEX.count_ones()) | cell.index()
    }

    /// An entry's group in `layout`, as an integer with the same order as the group's tuple
    /// (`CellKey` is ordered by its bits), and its member.
    fn group_and_member(layout: Layout, (task, cell, key): (u32, CellId, CellKey)) -> (u64, u32) {
        match layout {
            Layout::ByTaskCell => (
                ((task as u64) << 32) | cell_bits(cell) as u64,
                key.to_bits(),
            ),
            Layout::ByCellKey => (
                ((cell_bits(cell) as u64) << 32) | key.to_bits() as u64,
                task,
            ),
        }
    }

    /// An entry as an integer ordered like its tuple in `layout`, group first, then member.
    /// Integers compare faster than tuples.
    fn pack(layout: Layout, entry: (u32, CellId, CellKey)) -> u128 {
        let (group, member) = group_and_member(layout, entry);
        ((group as u128) << 32) | member as u128
    }

    /// A group of a layout, counted by [`count_groups`].
    struct Group {
        /// The number of entries in the group, and while they're placed, the position of the
        /// next one.
        count: u32,
        /// The index of an entry of the group, to recover the group's task, cell or key.
        first: u32,
    }

    /// Counts the entries of each group in both layouts with hash maps. Returns the layout to
    /// write (by cell and key iff it has fewer groups, as when both layouts are sorted) with its
    /// groups.
    ///
    /// Only the smaller count is needed exactly, and large sets have far fewer groups than
    /// entries in at least one layout. So a layout stops counting once it has more than an eighth
    /// of the entries (or [`SORT_INLINE`]) groups, and the other layout is chosen. Returns `None`
    /// when both stop, to count the groups by sorting instead.
    fn count_groups(entries: &[(u32, CellId, CellKey)]) -> Option<(Layout, FxHashMap<u64, Group>)> {
        let cap = (entries.len() / 8).max(SORT_INLINE);
        let mut task_cells = Some(GroupCounter::default());
        let mut cell_keys = Some(GroupCounter::default());
        for (index, &entry) in entries.iter().enumerate() {
            for (layout, counter) in [
                (Layout::ByTaskCell, &mut task_cells),
                (Layout::ByCellKey, &mut cell_keys),
            ] {
                if let Some(c) = counter
                    && !c.add(group_and_member(layout, entry).0, index, cap)
                {
                    *counter = None;
                }
            }
            if task_cells.is_none() && cell_keys.is_none() {
                return None;
            }
        }
        let task_cells = task_cells.and_then(|counter| counter.finish(cap));
        let cell_keys = cell_keys.and_then(|counter| counter.finish(cap));
        // A layout that stopped counting has more than `cap` groups, so more than the other one.
        match (task_cells, cell_keys) {
            (Some(task_cells), Some(cell_keys)) if cell_keys.len() < task_cells.len() => {
                Some((Layout::ByCellKey, cell_keys))
            }
            (Some(task_cells), _) => Some((Layout::ByTaskCell, task_cells)),
            (None, cell_keys) => Some((Layout::ByCellKey, cell_keys?)),
        }
    }

    /// Counts the entries of the groups of one layout. Consecutive entries are often in the same
    /// group (a task reads many keys of a cell at once), so a run of them is counted with one
    /// lookup.
    #[derive(Default)]
    struct GroupCounter {
        groups: FxHashMap<u64, Group>,
        /// The group of the current run, its first entry and its length.
        run: Option<(u64, u32, u32)>,
    }

    impl GroupCounter {
        /// Adds the entry at `index` in `group`. Returns `false` if that would exceed `cap`
        /// groups.
        fn add(&mut self, group: u64, index: usize, cap: usize) -> bool {
            match &mut self.run {
                Some((run_group, _, count)) if *run_group == group => {
                    *count += 1;
                    true
                }
                _ => {
                    let fits = self.flush(cap);
                    self.run = Some((group, index as u32, 1));
                    fits
                }
            }
        }

        /// Adds the current run to its group. Returns `false` if that would exceed `cap` groups.
        fn flush(&mut self, cap: usize) -> bool {
            let Some((group, first, count)) = self.run.take() else {
                return true;
            };
            let full = self.groups.len() >= cap;
            match self.groups.entry(group) {
                Entry::Occupied(mut e) => e.get_mut().count += count,
                Entry::Vacant(_) if full => return false,
                Entry::Vacant(e) => {
                    e.insert(Group { count, first });
                }
            }
            true
        }

        /// Adds the last run. Returns the groups, or `None` if there are more than `cap`.
        fn finish(mut self, cap: usize) -> Option<FxHashMap<u64, Group>> {
            self.flush(cap).then_some(self.groups)
        }
    }

    /// Writes `entries` in `layout`, given the entry counts of its `groups`: sorts the groups,
    /// places the members of the entries in their groups, and sorts each group's members.
    fn write_counted_groups(
        entries: &[(u32, CellId, CellKey)],
        layout: Layout,
        mut groups: FxHashMap<u64, Group>,
        encoder: &mut TurboBincodeEncoder<'_>,
    ) {
        let mut order: Vec<(u64, u32, u32)> = groups
            .iter()
            .map(|(&group, g)| (group, g.first, g.count))
            .collect();
        order.sort_unstable_by_key(|&(group, ..)| group);
        // Turn each group's count into the position of its first member.
        let mut start = 0;
        for &(group, _, count) in &order {
            groups.get_mut(&group).expect("counted group").count = start;
            start += count;
        }
        // Consecutive entries are often in the same group, so the position of the next member of
        // the current group is kept out of the map until the group changes.
        let mut members = vec![0u32; entries.len()];
        let mut run_group = None;
        let mut next = 0;
        for &entry in entries {
            let (group, member) = group_and_member(layout, entry);
            if run_group != Some(group) {
                if let Some(run_group) = run_group {
                    groups.get_mut(&run_group).expect("counted group").count = next;
                }
                run_group = Some(group);
                next = groups.get(&group).expect("counted group").count;
            }
            members[next as usize] = member;
            next += 1;
        }
        let mut rest: &mut [u32] = &mut members;
        let groups = order.iter().map(move |&(_, first, count)| {
            let (group, tail) = std::mem::take(&mut rest).split_at_mut(count as usize);
            rest = tail;
            group.sort_unstable();
            (entries[first as usize], &*group)
        });
        match layout {
            Layout::ByTaskCell => write_by_task_cell(
                groups.map(|((task, cell, _), keys)| (task, cell, keys.iter().copied())),
                encoder,
            ),
            Layout::ByCellKey => write_by_cell_key(
                groups.map(|((_, cell, key), tasks)| (cell, key.to_bits(), tasks.iter().copied())),
                encoder,
            ),
        }
    }

    /// Writes the grouping byte and the `(cell, key bits, sorted tasks)` groups, sorted by cell
    /// and key.
    fn write_by_cell_key<T: ExactSizeIterator<Item = u32>>(
        groups: impl Iterator<Item = (CellId, u32, T)>,
        encoder: &mut TurboBincodeEncoder<'_>,
    ) {
        bincode::enc::Encoder::writer(encoder)
            .buffer
            .push(BY_CELL_KEY);
        let mut cells = CellIdWriter {
            repeats: true,
            ..Default::default()
        };
        for (cell, key, tasks) in groups {
            cells.write(cell, encoder);
            write_key_bits(encoder, key);
            encode_sorted_ids(tasks, encoder);
        }
    }

    /// Writes the grouping byte and the `(task, cell, sorted key bits)` groups, sorted by task
    /// and cell.
    fn write_by_task_cell<K: ExactSizeIterator<Item = u32>>(
        groups: impl Iterator<Item = (u32, CellId, K)>,
        encoder: &mut TurboBincodeEncoder<'_>,
    ) {
        bincode::enc::Encoder::writer(encoder)
            .buffer
            .push(BY_TASK_CELL);
        let mut prev_task: Option<u32> = None;
        let mut cells = CellIdWriter::default();
        for (task, cell, keys) in groups {
            leb128::encode_u32(encoder, prev_task.map_or(task, |prev| task - prev));
            if prev_task != Some(task) {
                cells = CellIdWriter::default();
            }
            prev_task = Some(task);
            cells.write(cell, encoder);
            encode_count(encoder, keys.len());
            for key in keys {
                write_key_bits(encoder, key);
            }
        }
    }

    pub fn decode<const INLINE: usize, D: Decoder>(
        decoder: &mut D,
    ) -> Result<EdgeSet<(CellRef, CellKey), INLINE>, DecodeError> {
        const UNSORTED: DecodeError = DecodeError::Other("keyed cell ref keys are not sorted");
        let len = decode_count(decoder)?;
        // Both groupings write each entry once, which the checks below enforce for the keys, so
        // the entries are distinct and are pushed without a lookup into an exact allocation.
        let mut set = EdgeSet::with_capacity(len);
        if len == 1 {
            let task = decode_task_id(leb128::decode_u32(decoder)?)?;
            let cell = CellIdReader::default().read(decoder)?;
            let key = CellKey::decode(decoder)?;
            set.push((CellRef { task, cell }, key));
        } else if len > 1 {
            let mut read = 0;
            match u8::decode(decoder)? {
                BY_TASK_CELL => {
                    let mut prev_task: Option<u32> = None;
                    let mut cells = CellIdReader::default();
                    while read < len {
                        let gap = leb128::decode_u32(decoder)?;
                        let task = match prev_task {
                            None => gap,
                            Some(prev) => prev
                                .checked_add(gap)
                                .ok_or(DecodeError::Other("task id gap overflows a u32"))?,
                        };
                        if prev_task != Some(task) {
                            cells = CellIdReader::default();
                        }
                        prev_task = Some(task);
                        let cell = cells.read(decoder)?;
                        let count = decode_group_len(decoder, read, len)?;
                        let cell_ref = CellRef {
                            task: decode_task_id(task)?,
                            cell,
                        };
                        let mut prev_key: Option<CellKey> = None;
                        for _ in 0..count {
                            let key = CellKey::decode(decoder)?;
                            if prev_key.is_some_and(|prev| prev >= key) {
                                return Err(UNSORTED);
                            }
                            prev_key = Some(key);
                            set.push((cell_ref, key));
                        }
                        read += count;
                    }
                }
                BY_CELL_KEY => {
                    let mut cells = CellIdReader {
                        repeats: true,
                        ..Default::default()
                    };
                    let mut prev: Option<(CellId, CellKey)> = None;
                    while read < len {
                        let cell = cells.read(decoder)?;
                        let key = CellKey::decode(decoder)?;
                        // Within a cell the keys are sorted, so a (cell, key) is never repeated.
                        if prev.is_some_and(|(prev_cell, prev_key)| {
                            prev_cell == cell && prev_key >= key
                        }) {
                            return Err(UNSORTED);
                        }
                        prev = Some((cell, key));
                        let count = decode_group_len(decoder, read, len)?;
                        decode_sorted_ids(decoder, count, |task| {
                            set.push((CellRef { task, cell }, key))
                        })?;
                        read += count;
                    }
                }
                _ => return Err(DecodeError::Other("unknown keyed cell ref set grouping")),
            }
        }
        Ok(set)
    }
}

/// Reads a group's entry count, which must be at least one and fit in the remaining `len`.
fn decode_group_len<D: Decoder>(
    decoder: &mut D,
    read: usize,
    len: usize,
) -> Result<usize, DecodeError> {
    let count = decode_count(decoder)?;
    if count == 0 || count > len - read {
        return Err(DecodeError::Other("edge group count out of range"));
    }
    Ok(count)
}

/// The id after `prev` in a run written by [`encode_sorted_ids`], given its encoded `value`.
fn next_id(prev: Option<u32>, value: u32) -> Result<u32, DecodeError> {
    match prev {
        None => Ok(value),
        Some(prev) => prev
            .checked_add(value)
            .and_then(|id| id.checked_add(1))
            .ok_or(DecodeError::Other("task id gap overflows a u32")),
    }
}

fn decode_task_id(id: u32) -> Result<TaskId, DecodeError> {
    TaskId::new(id).ok_or(DecodeError::Other("zero task id"))
}

#[cfg(test)]
mod tests {
    use auto_hash_map::EdgeSet;
    use turbo_bincode::{new_turbo_bincode_decoder, new_turbo_bincode_encoder};

    use super::*;
    use crate::backend::counter_map::CounterMap;

    fn id(id: u32) -> TaskId {
        TaskId::new(id).unwrap()
    }

    fn encode_with(f: impl FnOnce(&mut TurboBincodeEncoder<'_>) -> usize) -> (Vec<u8>, usize) {
        let mut buf = Vec::new();
        let count = f(&mut new_turbo_bincode_encoder(&mut buf));
        (buf, count)
    }

    fn roundtrip_set(ids: &[u32]) -> Vec<u8> {
        let set: EdgeSet<TaskId, 4> = ids.iter().map(|&i| id(i)).collect();
        let (buf, count) = encode_with(|e| task_id_set::encode(set.iter(), e));
        assert_eq!(count, ids.len());
        let mut decoder = new_turbo_bincode_decoder(&buf);
        let decoded: EdgeSet<TaskId, 4> = task_id_set::decode(&mut decoder).unwrap();
        assert!(decoder.reader().buffer.is_empty());
        assert_eq!(decoded, set);
        assert!(!decoded.is_hash_table());
        buf
    }

    #[test]
    fn task_id_set_roundtrips() {
        assert_eq!(roundtrip_set(&[]), [0]);
        assert_eq!(roundtrip_set(&[5]), [1, 5]);
        // Sorted, then gaps minus one: 3, 4 -> 0, 9 -> 4.
        assert_eq!(roundtrip_set(&[9, 3, 4]), [3, 3, 0, 4]);
        // The largest persistent id: below the transient bit.
        roundtrip_set(&[1, 0x3fff_ffff]);
        roundtrip_set(&(1..=1000).rev().map(|i| i * 7919).collect::<Vec<_>>());
    }

    #[test]
    fn task_id_set_skips_filtered_entries() {
        let set: EdgeSet<TaskId, 4> = [1, 2, 3, 4].into_iter().map(id).collect();
        let (buf, count) =
            encode_with(|e| task_id_set::encode(set.iter().filter(|id| ***id % 2 == 0), e));
        assert_eq!(count, 2);
        let decoded: EdgeSet<TaskId, 4> =
            task_id_set::decode(&mut new_turbo_bincode_decoder(&buf)).unwrap();
        assert_eq!(decoded, [2, 4].into_iter().map(id).collect());
    }

    #[test]
    fn task_id_set_rejects_corrupt_input() {
        let decode = |bytes: &[u8]| {
            task_id_set::decode::<4, _>(&mut new_turbo_bincode_decoder(bytes)).map(|_| ())
        };
        // A zero id.
        assert!(decode(&[1, 0]).is_err());
        // A gap past u32::MAX.
        assert!(decode(&[2, 0xff, 0xff, 0xff, 0xff, 0x0f, 0]).is_err());
        // Fewer ids than the length.
        assert!(decode(&[3, 1, 1]).is_err());
    }

    fn roundtrip_counters<V: EncodedCount + std::fmt::Debug + Eq>(entries: &[(u32, V)]) -> Vec<u8> {
        let map: CounterMap<TaskId, V, 3> = entries.iter().map(|&(i, v)| (id(i), v)).collect();
        let (buf, count) = encode_with(|e| task_id_counter_map::encode(map.iter(), e));
        assert_eq!(count, entries.len());
        let mut decoder = new_turbo_bincode_decoder(&buf);
        let decoded: CounterMap<TaskId, V, 3> = task_id_counter_map::decode(&mut decoder).unwrap();
        assert!(decoder.reader().buffer.is_empty());
        assert_eq!(decoded, map);
        buf
    }

    #[test]
    fn task_id_counter_map_roundtrips() {
        assert_eq!(roundtrip_counters::<u32>(&[]), [0, 0]);
        // All ones: no exceptions.
        assert_eq!(roundtrip_counters::<u32>(&[(7, 1), (3, 1)]), [2, 3, 3, 0]);
        // One exception, at index 1 (id 7), count 5.
        assert_eq!(
            roundtrip_counters::<u32>(&[(7, 5), (3, 1)]),
            [2, 3, 3, 1, 1, 5]
        );
        roundtrip_counters::<u32>(&[(1, u32::MAX), (2, 1), (100_000, 2)]);
        // Signed counts are zigzag encoded: -1 -> 1.
        assert_eq!(roundtrip_counters::<i32>(&[(4, -1)]), [1, 4, 1, 0, 1]);
        roundtrip_counters::<i32>(&[(1, i32::MIN), (2, i32::MAX), (9, 1), (10, -3)]);
    }

    #[test]
    fn task_id_counter_map_skips_zero_counts() {
        let entries = [(id(3), 0u32), (id(4), 2)];
        let (buf, count) = encode_with(|e| {
            task_id_counter_map::encode(entries.iter().map(|(id, count)| (id, count)), e)
        });
        assert_eq!(count, 1);
        let decoded: CounterMap<TaskId, u32, 3> =
            task_id_counter_map::decode(&mut new_turbo_bincode_decoder(&buf)).unwrap();
        assert_eq!(decoded, [(id(4), 2)].into_iter().collect());
    }

    #[test]
    fn task_id_counter_map_rejects_corrupt_input() {
        let decode = |bytes: &[u8]| {
            task_id_counter_map::decode::<u32, 3, _>(&mut new_turbo_bincode_decoder(bytes))
                .map(|_| ())
        };
        assert!(decode(&[1, 5, 1, 0, 2]).is_ok());
        // An exception index past the entries.
        assert!(decode(&[1, 5, 1, 1, 2]).is_err());
        // A zero count.
        assert!(decode(&[1, 5, 1, 0, 0]).is_err());
        // A count past u32::MAX.
        assert!(decode(&[1, 5, 1, 0, 0x80, 0x80, 0x80, 0x80, 0x10]).is_err());
    }

    fn cell_ref(task: u32, ty: u16, index: u32) -> CellRef {
        CellRef {
            task: id(task),
            cell: CellId::new(ValueTypeId::new(ty).unwrap(), index),
        }
    }

    /// Round trips `refs` and returns the encoding.
    fn roundtrip_cell_refs(refs: &[CellRef]) -> Vec<u8> {
        let set: EdgeSet<CellRef, 3> = refs.iter().copied().collect();
        let (buf, count) = encode_with(|e| cell_ref_set::encode(set.iter(), e));
        assert_eq!(count, refs.len());
        let mut decoder = new_turbo_bincode_decoder(&buf);
        let decoded: EdgeSet<CellRef, 3> = cell_ref_set::decode(&mut decoder).unwrap();
        assert!(decoder.reader().buffer.is_empty());
        assert_eq!(decoded, set);
        buf
    }

    #[test]
    fn cell_ref_set_roundtrips() {
        assert_eq!(roundtrip_cell_refs(&[]), [0]);
        // A single entry: task, then the cell's type and index.
        assert_eq!(roundtrip_cell_refs(&[cell_ref(9, 3, 2)]), [1, 9, 3, 2]);
        // One task, many cells: grouped by task (0). The cells share type 3, so after the first
        // each is a 0 type gap and an index gap minus one.
        assert_eq!(
            roundtrip_cell_refs(&[cell_ref(9, 3, 4), cell_ref(9, 3, 0), cell_ref(9, 3, 1)]),
            [3, 0, 9, 3, 3, 0, 0, 0, 0, 2]
        );
        // One cell, many tasks: grouped by cell (1), then the tasks as gaps.
        assert_eq!(
            roundtrip_cell_refs(&[cell_ref(9, 3, 0), cell_ref(7, 3, 0), cell_ref(8, 3, 0)]),
            [3, 1, 3, 0, 3, 7, 0, 0]
        );
        // Mixed groups, several value types, the largest ids.
        roundtrip_cell_refs(&[
            cell_ref(1, 1, 0),
            cell_ref(1, 2, 5),
            cell_ref(2, 1, 0),
            cell_ref(
                0x3fff_ffff,
                CellId::MAX_VALUE_TYPE_ID,
                CellId::MAX_CELL_INDEX,
            ),
            cell_ref(0x3fff_ffff, 1, 0),
        ]);
        let many_tasks: Vec<_> = (1..500)
            .map(|task| cell_ref(task * 3, 7, task % 2))
            .collect();
        roundtrip_cell_refs(&many_tasks);
        let many_cells: Vec<_> = (0..500)
            .map(|index| cell_ref(4, 1 + (index % 3) as u16, index))
            .collect();
        roundtrip_cell_refs(&many_cells);
    }

    #[test]
    fn cell_ref_set_rejects_corrupt_input() {
        let decode = |bytes: &[u8]| {
            cell_ref_set::decode::<3, _>(&mut new_turbo_bincode_decoder(bytes)).map(|_| ())
        };
        assert!(decode(&[1, 9, 3, 2]).is_ok());
        // A zero task.
        assert!(decode(&[1, 0, 3, 2]).is_err());
        // A zero value type.
        assert!(decode(&[1, 9, 0, 2]).is_err());
        // A value type past the 10 bits a cell id holds.
        assert!(decode(&[1, 9, 0x80, 0x08, 2]).is_err());
        // An unknown grouping.
        assert!(decode(&[2, 2, 9, 1, 3, 0]).is_err());
        // A group with more entries than the set.
        assert!(decode(&[2, 0, 9, 3, 3, 0, 0, 0]).is_err());
        // An empty group.
        assert!(decode(&[2, 0, 9, 0]).is_err());
    }

    fn keyed(task: u32, ty: u16, index: u32, key: u32) -> (CellRef, CellKey) {
        (cell_ref(task, ty, index), CellKey::hash(key))
    }

    /// Round trips `entries` and returns the encoding.
    fn roundtrip_keyed(entries: &[(CellRef, CellKey)]) -> Vec<u8> {
        let set: EdgeSet<(CellRef, CellKey), 1> = entries.iter().copied().collect();
        let (buf, count) = encode_with(|e| keyed_cell_ref_set::encode(set.iter(), e));
        assert_eq!(count, entries.len());
        let mut decoder = new_turbo_bincode_decoder(&buf);
        let decoded: EdgeSet<(CellRef, CellKey), 1> =
            keyed_cell_ref_set::decode(&mut decoder).unwrap();
        assert!(decoder.reader().buffer.is_empty());
        assert_eq!(decoded, set);
        buf
    }

    #[test]
    fn keyed_cell_ref_set_roundtrips() {
        assert_eq!(roundtrip_keyed(&[]), [0]);
        // A single entry: task, cell type and index, then the 4 byte key.
        assert_eq!(
            roundtrip_keyed(&[keyed(9, 3, 2, 0x55)]),
            [1, 9, 3, 2, 0x55, 0, 0, 0]
        );
        // Many keys of one cell of one task: grouped by task and cell (0), keys sorted.
        assert_eq!(
            roundtrip_keyed(&[keyed(9, 3, 2, 7), keyed(9, 3, 2, 5)]),
            [2, 0, 9, 3, 2, 2, 5, 0, 0, 0, 7, 0, 0, 0]
        );
        // One key of one cell read by many tasks: grouped by cell and key (1).
        assert_eq!(
            roundtrip_keyed(&[keyed(9, 3, 2, 7), keyed(8, 3, 2, 7), keyed(4, 3, 2, 7)]),
            [3, 1, 3, 2, 7, 0, 0, 0, 3, 4, 3, 0]
        );
        // Several cells of a task, and the same cell with several keys read by many tasks.
        roundtrip_keyed(&[
            keyed(1, 1, 0, 1),
            keyed(1, 1, 0, 2),
            keyed(1, 2, 5, 1),
            keyed(2, 1, 0, 1),
            keyed(
                0x3fff_ffff,
                CellId::MAX_VALUE_TYPE_ID,
                CellId::MAX_CELL_INDEX,
                u32::MAX,
            ),
        ]);
        let readers: Vec<_> = (1..300)
            .flat_map(|task| {
                [
                    keyed(task, 7, 0, 10),
                    keyed(task, 7, 0, 20),
                    keyed(task, 7, 1, 10),
                ]
            })
            .collect();
        roundtrip_keyed(&readers);
        let lookups: Vec<_> = (0..300)
            .map(|key| keyed(5, 2, key % 4, key * 7919))
            .collect();
        roundtrip_keyed(&lookups);
    }

    /// The encoding of a keyed cell ref set that sorts both layouts to count their groups, which
    /// `keyed_cell_ref_set::encode` must reproduce byte for byte.
    fn reference_keyed_encode(entries: &[(CellRef, CellKey)]) -> Vec<u8> {
        let mut buf = Vec::new();
        let encoder = &mut new_turbo_bincode_encoder(&mut buf);
        let write_key = |encoder: &mut TurboBincodeEncoder<'_>, key: CellKey| {
            bincode::enc::Encoder::writer(encoder)
                .buffer
                .extend_from_slice(&key.to_bits().to_le_bytes())
        };
        let mut by_task_cell: Vec<(u32, CellId, CellKey)> = entries
            .iter()
            .map(|&(r, key)| (*r.task, r.cell, key))
            .collect();
        let len = by_task_cell.len();
        encode_count(encoder, len);
        if len <= 1 {
            if let Some(&(task, cell, key)) = by_task_cell.first() {
                leb128::encode_u32(encoder, task);
                CellIdWriter::default().write(cell, encoder);
                write_key(encoder, key);
            }
            return buf;
        }
        by_task_cell.sort_unstable();
        let mut by_cell_key: Vec<(CellId, CellKey, u32)> = by_task_cell
            .iter()
            .map(|&(task, cell, key)| (cell, key, task))
            .collect();
        by_cell_key.sort_unstable();
        let task_cell_groups = by_task_cell
            .chunk_by(|a, b| (a.0, a.1) == (b.0, b.1))
            .count();
        let cell_key_groups = by_cell_key
            .chunk_by(|a, b| (a.0, a.1) == (b.0, b.1))
            .count();
        if cell_key_groups < task_cell_groups {
            bincode::enc::Encoder::writer(encoder).buffer.push(1);
            let mut cells = CellIdWriter {
                repeats: true,
                ..Default::default()
            };
            for group in by_cell_key.chunk_by(|a, b| (a.0, a.1) == (b.0, b.1)) {
                cells.write(group[0].0, encoder);
                write_key(encoder, group[0].1);
                encode_sorted_ids(group.iter().map(|&(_, _, task)| task), encoder);
            }
        } else {
            bincode::enc::Encoder::writer(encoder).buffer.push(0);
            let mut prev_task: Option<u32> = None;
            let mut cells = CellIdWriter::default();
            for group in by_task_cell.chunk_by(|a, b| (a.0, a.1) == (b.0, b.1)) {
                let task = group[0].0;
                leb128::encode_u32(encoder, prev_task.map_or(task, |prev| task - prev));
                if prev_task != Some(task) {
                    cells = CellIdWriter::default();
                }
                prev_task = Some(task);
                cells.write(group[0].1, encoder);
                encode_count(encoder, group.len());
                for &(_, _, key) in group {
                    write_key(encoder, key);
                }
            }
        }
        buf
    }

    /// A small deterministic xorshift generator for test inputs.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u32 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 >> 32) as u32
        }

        fn below(&mut self, n: u32) -> u32 {
            self.next() % n
        }
    }

    /// Distinct entries in the push order of a set of dependents: each (task, cell) pair's keys
    /// are adjacent, in random order. `tasks` readers each read `keys_per_read` keys of one of
    /// `cells` cells, drawn from a pool of `key_pool` keys per cell.
    fn keyed_dependents(
        rng: &mut Rng,
        tasks: u32,
        cells: u32,
        key_pool: u32,
        keys_per_read: u32,
    ) -> Vec<(CellRef, CellKey)> {
        let mut seen = rustc_hash::FxHashSet::default();
        let mut entries = Vec::new();
        for _ in 0..tasks {
            let task = 1 + rng.below(0x3fff_fffe);
            let cell = rng.below(cells);
            let (ty, index) = (1 + (cell % 3) as u16, cell / 3);
            for _ in 0..1 + rng.below(keys_per_read) {
                let entry = keyed(
                    task,
                    ty,
                    index,
                    rng.below(key_pool).wrapping_mul(2_654_435_761),
                );
                if seen.insert(entry) {
                    entries.push(entry);
                }
            }
        }
        entries
    }

    #[test]
    fn keyed_cell_ref_set_matches_reference_encoding() {
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        let mut inputs: Vec<Vec<(CellRef, CellKey)>> = vec![
            vec![],
            vec![keyed(9, 3, 2, 0x55)],
            // Ties: 2 (task, cell) groups and 2 (cell, key) groups group by task and cell.
            vec![keyed(1, 1, 0, 1), keyed(2, 1, 0, 2)],
            vec![keyed(1, 1, 0, 1), keyed(1, 1, 0, 2), keyed(2, 1, 0, 1)],
            // A repeated cell across tasks and value types, and extreme ids.
            vec![
                keyed(1, 1, 0, 1),
                keyed(1, 2, 5, 1),
                keyed(2, 1, 0, 1),
                keyed(
                    0x3fff_ffff,
                    CellId::MAX_VALUE_TYPE_ID,
                    CellId::MAX_CELL_INDEX,
                    u32::MAX,
                ),
                keyed(0x3fff_ffff, 1, 0, 0),
            ],
        ];
        for &(tasks, cells, key_pool, keys_per_read) in &[
            // Many readers of a few keys: by cell and key.
            (3000, 1, 20, 3),
            // A few readers of many keys: by task and cell.
            (20, 2, 1_000_000, 300),
            // Close counts, and mostly distinct entries (both hash sets fill up).
            (500, 7, 400, 8),
            (4000, 50, 1_000_000_000, 2),
            (2000, 1, 2000, 2),
        ] {
            inputs.push(keyed_dependents(
                &mut rng,
                tasks,
                cells,
                key_pool,
                keys_per_read,
            ));
        }
        for input in &inputs {
            let expected = reference_keyed_encode(input);
            // With the default threshold, with the hash sets for every set, and never with them.
            for threshold in [None, Some(0), Some(usize::MAX)] {
                let set: EdgeSet<(CellRef, CellKey), 1> = input.iter().copied().collect();
                let (buf, count) = encode_with(|e| match threshold {
                    None => keyed_cell_ref_set::encode(set.iter(), e),
                    Some(threshold) => {
                        let mut entries: Vec<_> = input
                            .iter()
                            .map(|&(r, key)| (*r.task, r.cell, key))
                            .collect();
                        keyed_cell_ref_set::encode_entries(&mut entries, e, threshold)
                    }
                });
                assert_eq!(count, input.len());
                assert!(
                    buf == expected,
                    "encoding of {} entries differs (threshold {threshold:?})",
                    input.len()
                );
                let decoded: EdgeSet<(CellRef, CellKey), 1> =
                    keyed_cell_ref_set::decode(&mut new_turbo_bincode_decoder(&buf)).unwrap();
                assert_eq!(decoded, set);
            }
        }
    }

    #[test]
    fn keyed_cell_ref_set_rejects_corrupt_input() {
        let decode = |bytes: &[u8]| {
            keyed_cell_ref_set::decode::<1, _>(&mut new_turbo_bincode_decoder(bytes)).map(|_| ())
        };
        assert!(decode(&[2, 0, 9, 3, 2, 2, 5, 0, 0, 0, 7, 0, 0, 0]).is_ok());
        // Keys of a group out of order, or repeated.
        assert!(decode(&[2, 0, 9, 3, 2, 2, 7, 0, 0, 0, 5, 0, 0, 0]).is_err());
        assert!(decode(&[2, 0, 9, 3, 2, 2, 5, 0, 0, 0, 5, 0, 0, 0]).is_err());
        // The same (cell, key) group twice.
        assert!(decode(&[2, 1, 3, 2, 7, 0, 0, 0, 1, 4, 0, 0, 7, 0, 0, 0, 1, 5]).is_err());
        // An unknown grouping.
        assert!(decode(&[2, 2, 9, 3, 2, 2, 5, 0, 0, 0, 7, 0, 0, 0]).is_err());
        // A truncated key.
        assert!(decode(&[1, 9, 3, 2, 0x55, 0]).is_err());
    }
}
