//! Unified cell storage.
//!
//! Every task cell — whether its value type is bincode-serializable, hash-only, derivable, or
//! non-reconstructible — lives in a single [`CellData`], grouped by value type.
//!
//! A task allocates cell indices from a counter per value type, so a value type's cells are a
//! vector indexed by cell index, and the vector's length is the number of cells of that type the
//! task created. A slot is `None` when the cell exists but its value isn't in memory: it was
//! evicted, or its value type isn't persisted and the task was restored from disk. Reading such a
//! cell recomputes the task; reading past the end of the vector is reading a cell that no longer
//! exists.

use std::mem;

use bincode::error::{DecodeError, EncodeError};
use smallvec::SmallVec;
use turbo_bincode::{
    TurboBincodeDecode, TurboBincodeDecoder, TurboBincodeEncode, TurboBincodeEncoder,
    impl_decode_for_turbo_bincode_decode, impl_encode_for_turbo_bincode_encode, leb128,
};
use turbo_tasks::{
    CellId, Evictability, SharedReference, ShrinkToFit, ValueTypeId, ValueTypePersistence, registry,
};

use crate::backend::storage_schema::{DropPartial, DropPartialOutcome, MergeRestore};

/// The cells of one value type, indexed by cell index. The value is stored as [`SharedReference`]
/// rather than [`TypedSharedReference`](turbo_tasks::TypedSharedReference): the value type is
/// shared by the whole vector.
type Cells = Vec<Option<SharedReference>>;

/// [`Cells`] that hold a single cell without a heap allocation: most tasks with cells have one
/// value type with one cell. 24 bytes with `smallvec`'s `union` feature.
type InlineCells = SmallVec<[Option<SharedReference>; 1]>;

/// The cells of a task, grouped by value type. See the [module docs](self).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CellData(Repr);

/// 32 bytes, so a `LazyField` holding it is no larger than for the other collections.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
enum Repr {
    #[default]
    Empty,
    /// One value type. A single cell, the most common case, is stored inline.
    Single(ValueTypeId, InlineCells),
    /// Two or more value types: every cell, sorted by [`CellId`] (so by value type, then index).
    /// Each value type's cells are dense from index 0, cells without a value included, so their
    /// number is the length of the value type's run. A flat list costs 24 bytes per cell, where a
    /// vector per value type would add a header and an allocation for each, and most of these
    /// value types have a single cell.
    Many(Vec<(CellId, Option<SharedReference>)>),
}

/// The cells of one value type, borrowed.
#[derive(Clone, Copy)]
enum TypeCells<'a> {
    Slice(&'a [Option<SharedReference>]),
    Run(&'a [(CellId, Option<SharedReference>)]),
}

impl<'a> TypeCells<'a> {
    fn len(self) -> usize {
        match self {
            TypeCells::Slice(cells) => cells.len(),
            TypeCells::Run(run) => run.len(),
        }
    }

    fn get(self, index: usize) -> Option<&'a Option<SharedReference>> {
        match self {
            TypeCells::Slice(cells) => cells.get(index),
            TypeCells::Run(run) => run.get(index).map(|(_, cell)| cell),
        }
    }

    fn iter(self) -> impl Iterator<Item = &'a Option<SharedReference>> {
        let (slice, run): (&[_], &[_]) = match self {
            TypeCells::Slice(cells) => (cells, &[]),
            TypeCells::Run(run) => (&[], run),
        };
        slice.iter().chain(run.iter().map(|(_, cell)| cell))
    }
}

/// The range of `ty`'s run in a [`Repr::Many`] list.
fn run_range(
    cells: &[(CellId, Option<SharedReference>)],
    ty: ValueTypeId,
) -> std::ops::Range<usize> {
    let start = cells.partition_point(|(cell, _)| cell.type_id() < ty);
    let len = cells[start..].partition_point(|(cell, _)| cell.type_id() == ty);
    start..start + len
}

impl Repr {
    fn into_types(self) -> Vec<(ValueTypeId, Cells)> {
        match self {
            Repr::Empty => Vec::new(),
            Repr::Single(ty, cells) => vec![(ty, cells.into_vec())],
            Repr::Many(cells) => {
                let mut types: Vec<(ValueTypeId, Cells)> = Vec::new();
                for (cell_id, cell) in cells {
                    match types.last_mut() {
                        Some((ty, cells)) if *ty == cell_id.type_id() => cells.push(cell),
                        _ => types.push((cell_id.type_id(), vec![cell])),
                    }
                }
                types
            }
        }
    }

    /// Builds the compact representation of `types`, which must be sorted by type id. Value types
    /// without cells are dropped.
    fn from_types(mut types: Vec<(ValueTypeId, Cells)>) -> Self {
        types.retain(|(_, cells)| !cells.is_empty());
        match types.len() {
            0 => Repr::Empty,
            1 => {
                let (ty, mut cells) = types.pop().unwrap();
                // `from_vec` keeps the cells inline when they fit the vector's capacity.
                cells.shrink_to_fit();
                Repr::Single(ty, InlineCells::from_vec(cells))
            }
            _ => {
                let mut many = Vec::with_capacity(types.iter().map(|(_, cells)| cells.len()).sum());
                for (ty, cells) in types {
                    many.extend(
                        cells
                            .into_iter()
                            .enumerate()
                            .map(|(index, cell)| (CellId::new(ty, index as u32), cell)),
                    );
                }
                Repr::Many(many)
            }
        }
    }
}

impl CellData {
    #[cfg(test)]
    pub fn new() -> Self {
        Self::default()
    }

    /// The cells of each value type, sorted by type id.
    fn types(&self) -> impl Iterator<Item = (ValueTypeId, TypeCells<'_>)> {
        let (single, many): (Option<(ValueTypeId, TypeCells<'_>)>, &[_]) = match &self.0 {
            Repr::Empty => (None, &[]),
            Repr::Single(ty, cells) => (Some((*ty, TypeCells::Slice(cells))), &[]),
            Repr::Many(cells) => (None, cells.as_slice()),
        };
        single.into_iter().chain(
            many.chunk_by(|(a, _), (b, _)| a.type_id() == b.type_id())
                .map(|run| (run[0].0.type_id(), TypeCells::Run(run))),
        )
    }

    fn cells(&self, ty: ValueTypeId) -> Option<TypeCells<'_>> {
        match &self.0 {
            Repr::Empty => None,
            Repr::Single(t, cells) => (*t == ty).then_some(TypeCells::Slice(cells)),
            Repr::Many(cells) => {
                let range = run_range(cells, ty);
                (!range.is_empty()).then(|| TypeCells::Run(&cells[range]))
            }
        }
    }

    /// The slot of an existing cell.
    fn slot_mut(&mut self, cell: &CellId) -> Option<&mut Option<SharedReference>> {
        let (ty, index) = (cell.type_id(), cell.index() as usize);
        match &mut self.0 {
            Repr::Empty => None,
            Repr::Single(t, cells) => (*t == ty).then(|| cells.get_mut(index)).flatten(),
            Repr::Many(cells) => {
                let range = run_range(cells, ty);
                (index < range.len()).then(|| &mut cells[range.start + index].1)
            }
        }
    }

    /// Grows the cells of `ty` to at least `len`, adding cells without a value.
    fn grow(&mut self, ty: ValueTypeId, len: usize) {
        self.0 = match mem::take(&mut self.0) {
            Repr::Empty => Repr::Single(ty, InlineCells::from_elem(None, len)),
            Repr::Single(t, mut cells) if t == ty => {
                if cells.len() < len {
                    cells.resize(len, None);
                }
                Repr::Single(t, cells)
            }
            Repr::Many(mut cells) => {
                let range = run_range(&cells, ty);
                if range.len() < len {
                    let added =
                        (range.len()..len).map(|index| (CellId::new(ty, index as u32), None));
                    cells.splice(range.end..range.end, added);
                }
                Repr::Many(cells)
            }
            // One value type, and `ty` is another.
            other => {
                let mut types = other.into_types();
                types.push((ty, vec![None; len]));
                types.sort_unstable_by_key(|(t, _)| *t);
                Repr::from_types(types)
            }
        };
    }

    /// The value of `cell`, if it exists and is in memory.
    pub fn get(&self, cell: &CellId) -> Option<&SharedReference> {
        self.cells(cell.type_id())?
            .get(cell.index() as usize)?
            .as_ref()
    }

    pub fn contains_key(&self, cell: &CellId) -> bool {
        self.get(cell).is_some()
    }

    /// Whether storing `cell` grows the number of cells of its value type.
    pub fn insert_grows(&self, cell: &CellId) -> bool {
        self.cells(cell.type_id())
            .is_none_or(|cells| cell.index() as usize >= cells.len())
    }

    /// Stores the value of `cell`, growing the cells of its value type to include it. Returns the
    /// old value.
    pub fn insert(&mut self, cell: CellId, value: SharedReference) -> Option<SharedReference> {
        if self.insert_grows(&cell) {
            self.grow(cell.type_id(), cell.index() as usize + 1);
        }
        self.slot_mut(&cell).unwrap().replace(value)
    }

    /// Removes the value of `cell`. The cell still exists: the number of cells of its value type
    /// doesn't change.
    pub fn remove(&mut self, cell: &CellId) -> Option<SharedReference> {
        self.slot_mut(cell)?.take()
    }

    /// The number of cells whose values are in memory.
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.types()
            .map(|(_, cells)| cells.iter().filter(|cell| cell.is_some()).count())
            .sum()
    }

    /// Whether the task has no cells, not even ones whose values aren't in memory.
    pub fn is_empty(&self) -> bool {
        matches!(self.0, Repr::Empty)
    }

    /// The number of cells of value type `ty`, or `None` when there are none.
    pub fn cell_count(&self, ty: ValueTypeId) -> Option<u32> {
        self.cells(ty).map(|cells| cells.len() as u32)
    }

    /// Whether the number of cells of each value type is already `counts`, which must be sorted by
    /// type id.
    pub fn cell_counts_match(&self, counts: &[(ValueTypeId, u32)]) -> bool {
        self.types()
            .map(|(ty, cells)| (ty, cells.len() as u32))
            .eq(counts.iter().copied())
    }

    /// Sets the number of cells of each value type to `counts`, which must be sorted by type id:
    /// cells past a count are removed, missing cells are added without a value, and value types
    /// that aren't in `counts` are removed. Returns the values of the removed cells.
    pub fn set_cell_counts(&mut self, counts: &[(ValueTypeId, u32)]) -> Vec<SharedReference> {
        let mut removed = Vec::new();
        if self.cell_counts_match(counts) {
            return removed;
        }
        let mut existing = mem::take(&mut self.0).into_types().into_iter().peekable();
        let mut types = Vec::with_capacity(counts.len());
        for &(ty, count) in counts {
            while let Some((_, cells)) = existing.next_if(|(t, _)| *t < ty) {
                removed.extend(cells.into_iter().flatten());
            }
            let mut cells = match existing.next_if(|(t, _)| *t == ty) {
                Some((_, cells)) => cells,
                None => Vec::new(),
            };
            if cells.len() > count as usize {
                removed.extend(cells.drain(count as usize..).flatten());
            } else {
                cells.resize(count as usize, None);
            }
            types.push((ty, cells));
        }
        for (_, cells) in existing {
            removed.extend(cells.into_iter().flatten());
        }
        self.0 = Repr::from_types(types);
        removed
    }
}

impl MergeRestore for CellData {
    type Item = (ValueTypeId, Cells);

    /// Adds the restored value types. A value type that is already in memory is residue that
    /// eviction kept, so it's at least as current as the restored one, and it's kept.
    fn merge_restore(&mut self, items: impl IntoIterator<Item = Self::Item>) {
        let mut types = mem::take(&mut self.0).into_types();
        for (ty, cells) in items {
            if let Err(i) = types.binary_search_by_key(&ty, |(t, _)| *t) {
                types.insert(i, (ty, cells));
            } else {
                debug_assert!(
                    !matches!(
                        registry::get_value_type(ty).evictability,
                        Evictability::Always
                    ),
                    "Found an evictable cell in a task we are restoring into: {}",
                    registry::get_value_type(ty).ty.name,
                );
            }
        }
        self.0 = Repr::from_types(types);
    }
}

impl DropPartial for CellData {
    /// Drop the value types that are freely evictable, retain those that are not, with their
    /// counts. Called by the macro-generated `TaskStorage::drop_partial` on the data-eviction path.
    ///
    /// Dropped (`Evictability::Always`): persistable cells (restored from disk on next access),
    /// skip cells (re-derived by re-running the task), and hash-only cells (re-derived; hash gates
    /// spurious invalidation). Their counts are restored from disk too.
    ///
    /// Retained:
    /// - `Evictability::Expensive` — re-derivation is non-trivial, prefer keeping in memory.
    /// - `Evictability::Never` — value type holds session-scoped state that must not leave memory
    ///   (`State<>` cells, file watchers, worker pools).
    fn drop_partial(&mut self) -> DropPartialOutcome {
        let mut types = mem::take(&mut self.0).into_types();
        types.retain(|(ty, _)| match registry::get_value_type(*ty).evictability {
            Evictability::Always => false,
            Evictability::Expensive | Evictability::Never => true,
        });
        self.0 = Repr::from_types(types);
        if self.is_empty() {
            DropPartialOutcome::Empty
        } else {
            DropPartialOutcome::HasResidue
        }
    }
}

impl IntoIterator for CellData {
    type Item = (ValueTypeId, Cells);
    type IntoIter = std::vec::IntoIter<Self::Item>;

    fn into_iter(self) -> Self::IntoIter {
        self.0.into_types().into_iter()
    }
}

impl ShrinkToFit for CellData {
    fn shrink_to_fit(&mut self) {
        match &mut self.0 {
            Repr::Empty => {}
            // Moves a single cell back inline.
            Repr::Single(_, cells) => cells.shrink_to_fit(),
            Repr::Many(cells) => cells.shrink_to_fit(),
        }
    }
}

/// How a value type's cells are encoded, in the low bits of its header.
const MODE_BITS: u32 = 2;
/// Only the number of cells: the value type has no codec, or the task skips cell serialization.
const MODE_COUNT_ONLY: u32 = 0;
/// Every cell's value follows.
const MODE_ALL: u32 = 1;
/// A bitmap of the cells with a value follows, then those values.
const MODE_SOME: u32 = 2;

impl CellData {
    /// Writes the value types sorted by id, each with its number of cells and the values that are
    /// persisted:
    ///
    /// ```text
    /// value type count                    LEB128
    /// per value type:
    ///   value type id                     LEB128
    ///   count << 2 | mode                 LEB128
    ///   mode 0: nothing else
    ///   mode 1: count encoded values
    ///   mode 2: a bitmap of the cells with a value (count bits, LSB first), then those values
    /// ```
    ///
    /// The counts of every value type are written, so a restored task knows which cells exist even
    /// when their values aren't persisted. Values are written only for value types that are
    /// `Persistable`, and only when `with_values` is set: tasks using `skip_cell_serialization`
    /// persist just the counts. A value type's cells almost always all have a value, so a single
    /// cell costs 3-4 bytes on top of its value.
    pub fn encode_with_values(
        &self,
        with_values: bool,
        encoder: &mut TurboBincodeEncoder,
    ) -> Result<(), EncodeError> {
        leb128::encode_u32(encoder, self.types().count() as u32);
        for (ty, cells) in self.types() {
            leb128::encode_u32(encoder, *ty as u32);
            let count = cells.len() as u32;
            let encode_fn = match registry::get_value_type(ty).persistence {
                ValueTypePersistence::Persistable(encode_fn, _) if with_values => Some(encode_fn),
                _ => None,
            };
            let present = encode_fn.map_or(0, |_| cells.iter().filter(|c| c.is_some()).count());
            // A count is at most `MAX_CELL_INDEX + 1` (2^22), so the shift can't overflow.
            let header = |mode| (count << MODE_BITS) | mode;
            match encode_fn {
                Some(encode_fn) if present > 0 => {
                    if present == cells.len() {
                        leb128::encode_u32(encoder, header(MODE_ALL));
                    } else {
                        leb128::encode_u32(encoder, header(MODE_SOME));
                        let len = cells.len();
                        let mut byte = 0u8;
                        for (index, cell) in cells.iter().enumerate() {
                            byte |= (cell.is_some() as u8) << (index % 8);
                            if index % 8 == 7 || index + 1 == len {
                                bincode::Encode::encode(&byte, encoder)?;
                                byte = 0;
                            }
                        }
                    }
                    for cell in cells.iter().flatten() {
                        encode_fn(&*cell.0, encoder)?;
                    }
                }
                _ => leb128::encode_u32(encoder, header(MODE_COUNT_ONLY)),
            }
        }
        Ok(())
    }
}

impl TurboBincodeEncode for CellData {
    /// See [`CellData::encode_with_values`].
    fn encode(&self, encoder: &mut TurboBincodeEncoder) -> Result<(), EncodeError> {
        self.encode_with_values(true, encoder)
    }
}

impl<Context> TurboBincodeDecode<Context> for CellData {
    /// Reads the value types written by [`CellData::encode_with_values`], looking up each value
    /// type's bincode decode function once.
    ///
    /// Values of a value type that isn't `Persistable` are a decode error: the encoder doesn't
    /// write them.
    fn decode(decoder: &mut TurboBincodeDecoder) -> Result<Self, DecodeError> {
        let type_count = leb128::decode_u32(decoder)?;
        let mut types: Vec<(ValueTypeId, Cells)> = Vec::with_capacity(type_count as usize);
        for _ in 0..type_count {
            let ty = u16::try_from(leb128::decode_u32(decoder)?)
                .ok()
                .filter(|id| *id <= CellId::MAX_VALUE_TYPE_ID)
                .and_then(ValueTypeId::new)
                .ok_or(DecodeError::Other("CellData has an invalid ValueTypeId"))?;
            if types.last().is_some_and(|(last, _)| *last >= ty) {
                return Err(DecodeError::Other("CellData value types are not sorted"));
            }
            let header = leb128::decode_u32(decoder)?;
            let count = header >> MODE_BITS;
            if count > CellId::MAX_CELL_INDEX + 1 {
                return Err(DecodeError::Other(
                    "CellData cell count exceeds the cell index range",
                ));
            }
            let mut cells: Cells = vec![None; count as usize];
            let mode = header & ((1 << MODE_BITS) - 1);
            if mode != MODE_COUNT_ONLY {
                let value_type = registry::get_value_type(ty);
                let ValueTypePersistence::Persistable(_, decode_fn) = value_type.persistence else {
                    return Err(DecodeError::OtherString(format!(
                        "cell of type {} has no bincode decoder",
                        value_type.ty.global_name
                    )));
                };
                match mode {
                    MODE_ALL => {
                        for cell in &mut cells {
                            *cell = Some(decode_fn(decoder)?);
                        }
                    }
                    MODE_SOME => {
                        let mut present: SmallVec<[u8; 4]> = SmallVec::new();
                        for _ in 0..cells.len().div_ceil(8) {
                            present.push(bincode::Decode::decode(decoder)?);
                        }
                        for (index, cell) in cells.iter_mut().enumerate() {
                            if present[index / 8] & (1 << (index % 8)) != 0 {
                                *cell = Some(decode_fn(decoder)?);
                            }
                        }
                    }
                    _ => return Err(DecodeError::Other("CellData has an invalid encoding mode")),
                }
            }
            types.push((ty, cells));
        }
        Ok(Self(Repr::from_types(types)))
    }
}

impl_encode_for_turbo_bincode_encode!(CellData);
impl_decode_for_turbo_bincode_decode!(CellData);

#[cfg(test)]
mod tests {
    //! `drop_partial` must partition cells by their `Evictability` — keep
    //! the non-evictable ones, drop the rest. Tests below cover every
    //! `(persistence, evictability)` combination the macro currently emits,
    //! including the `Persistable + Never` combo (e.g. `DiskFileSystem`).
    //! The encoding tests cover counts, values, and cells whose values aren't
    //! in memory.
    use turbo_tasks::{self as turbo_tasks, VcValueType};

    use super::*;

    #[turbo_tasks::value]
    struct PersistableV(#[allow(dead_code)] u32);

    #[turbo_tasks::value(evict = "never")]
    struct PersistableNeverV(#[allow(dead_code)] u32);

    #[turbo_tasks::value(serialization = "skip")]
    struct SkipCheapV(#[allow(dead_code)] u32);

    #[turbo_tasks::value(serialization = "skip", evict = "last")]
    struct SkipExpensiveV(#[allow(dead_code)] u32);

    #[turbo_tasks::value(serialization = "skip", evict = "never", cell = "new", eq = "manual")]
    struct SessionStatefulV;

    #[turbo_tasks::value(serialization = "hash")]
    struct HashOnlyV(#[allow(dead_code)] u32);

    fn cell_of<V: VcValueType>(index: u32) -> CellId {
        CellId::new(V::get_value_type_id(), index)
    }

    fn dummy_ref() -> SharedReference {
        // The drop_partial logic only inspects the key's type_id, not the
        // value, so any Any + Send + Sync works.
        SharedReference::new(triomphe::Arc::new(0u32))
    }

    #[test]
    fn drop_partial_partitions_by_evictability() {
        let mut data = CellData::new();
        data.insert(cell_of::<PersistableV>(0), dummy_ref());
        data.insert(cell_of::<PersistableNeverV>(0), dummy_ref());
        data.insert(cell_of::<SkipCheapV>(0), dummy_ref());
        data.insert(cell_of::<SkipExpensiveV>(0), dummy_ref());
        data.insert(cell_of::<SessionStatefulV>(0), dummy_ref());
        data.insert(cell_of::<HashOnlyV>(0), dummy_ref());

        assert_eq!(data.drop_partial(), DropPartialOutcome::HasResidue);
        assert_eq!(data.len(), 3);
        assert!(data.contains_key(&cell_of::<PersistableNeverV>(0)));
        assert!(data.contains_key(&cell_of::<SkipExpensiveV>(0)));
        assert!(data.contains_key(&cell_of::<SessionStatefulV>(0)));
        assert!(!data.contains_key(&cell_of::<PersistableV>(0)));
        assert!(!data.contains_key(&cell_of::<SkipCheapV>(0)));
        assert!(!data.contains_key(&cell_of::<HashOnlyV>(0)));
    }

    #[test]
    fn drop_partial_fully_empties_when_all_evictable() {
        let mut data = CellData::new();
        data.insert(cell_of::<PersistableV>(0), dummy_ref());
        data.insert(cell_of::<SkipCheapV>(0), dummy_ref());
        data.insert(cell_of::<HashOnlyV>(0), dummy_ref());

        assert_eq!(data.drop_partial(), DropPartialOutcome::Empty);
        assert!(data.is_empty());
    }

    #[test]
    fn drop_partial_keeps_everything_when_all_non_evictable() {
        let mut data = CellData::new();
        data.insert(cell_of::<PersistableNeverV>(0), dummy_ref());
        data.insert(cell_of::<SkipExpensiveV>(0), dummy_ref());
        data.insert(cell_of::<SessionStatefulV>(0), dummy_ref());

        assert_eq!(data.drop_partial(), DropPartialOutcome::HasResidue);
        assert_eq!(data.len(), 3);
    }

    fn persistable(v: u32) -> SharedReference {
        SharedReference::new(triomphe::Arc::new(PersistableV(v)))
    }

    fn persistable_never(v: u32) -> SharedReference {
        SharedReference::new(triomphe::Arc::new(PersistableNeverV(v)))
    }

    fn roundtrip(data: &CellData) -> (Vec<u8>, CellData) {
        let mut buf = Vec::new();
        data.encode(&mut turbo_bincode::new_turbo_bincode_encoder(&mut buf))
            .unwrap();
        let mut decoder = turbo_bincode::new_turbo_bincode_decoder(&buf);
        let decoded = <CellData as TurboBincodeDecode<()>>::decode(&mut decoder).unwrap();
        assert!(
            bincode::de::Decoder::reader(&mut decoder).buffer.is_empty(),
            "trailing bytes"
        );
        (buf, decoded)
    }

    fn value_of(data: &CellData, cell: CellId) -> u32 {
        let reference = data.get(&cell).unwrap();
        reference
            .downcast_ref::<PersistableV>()
            .map(|v| v.0)
            .or_else(|| reference.downcast_ref::<PersistableNeverV>().map(|v| v.0))
            .unwrap()
    }

    #[test]
    fn encode_roundtrips_runs_gaps_and_skipped_cells() {
        let mut data = CellData::new();
        // A run from 0, a gap, and a run starting past 0 for the same type.
        for index in [0, 1, 2, 5, 9, 10] {
            data.insert(cell_of::<PersistableV>(index), persistable(100 + index));
        }
        // A second type whose only cell is at a non-zero index.
        data.insert(cell_of::<PersistableNeverV>(3), persistable_never(7));
        // Non-persistable cells are dropped on encode.
        data.insert(cell_of::<SkipCheapV>(0), dummy_ref());
        data.insert(cell_of::<HashOnlyV>(0), dummy_ref());

        let (_, decoded) = roundtrip(&data);
        assert_eq!(decoded.len(), 7);
        for index in [0, 1, 2, 5, 9, 10] {
            assert_eq!(
                value_of(&decoded, cell_of::<PersistableV>(index)),
                100 + index
            );
        }
        assert_eq!(value_of(&decoded, cell_of::<PersistableNeverV>(3)), 7);
    }

    #[test]
    fn encode_writes_counts_and_dense_values() {
        let mut data = CellData::new();
        let (buf, decoded) = roundtrip(&data);
        assert_eq!(buf, [0]);
        assert!(decoded.is_empty());

        data.insert(cell_of::<PersistableV>(0), persistable(1));
        data.insert(cell_of::<PersistableV>(1), persistable(2));
        let (buf, decoded) = roundtrip(&data);
        // value type count, type id, count << 2 | MODE_ALL, then the two values.
        let type_id = *PersistableV::get_value_type_id() as u32;
        let mut expected = Vec::new();
        let mut encoder = turbo_bincode::new_turbo_bincode_encoder(&mut expected);
        leb128::encode_u32(&mut encoder, 1);
        leb128::encode_u32(&mut encoder, type_id);
        leb128::encode_u32(&mut encoder, (2 << MODE_BITS) | MODE_ALL);
        assert_eq!(&buf[..expected.len()], &expected[..]);
        assert_eq!(value_of(&decoded, cell_of::<PersistableV>(1)), 2);
    }

    #[test]
    fn counts_are_persisted_without_values() {
        let mut data = CellData::new();
        for index in 0..3 {
            data.insert(cell_of::<SkipCheapV>(index), dummy_ref());
        }
        data.insert(cell_of::<PersistableV>(0), persistable(5));

        // A value type without a codec keeps its count but not its values.
        let (_, decoded) = roundtrip(&data);
        assert_eq!(decoded.cell_count(SkipCheapV::get_value_type_id()), Some(3));
        assert!(!decoded.contains_key(&cell_of::<SkipCheapV>(0)));
        assert_eq!(value_of(&decoded, cell_of::<PersistableV>(0)), 5);

        // A task that skips cell serialization persists only the counts.
        let mut buf = Vec::new();
        data.encode_with_values(
            false,
            &mut turbo_bincode::new_turbo_bincode_encoder(&mut buf),
        )
        .unwrap();
        let mut decoder = turbo_bincode::new_turbo_bincode_decoder(&buf);
        let decoded = <CellData as TurboBincodeDecode<()>>::decode(&mut decoder).unwrap();
        assert_eq!(
            decoded.cell_count(PersistableV::get_value_type_id()),
            Some(1)
        );
        assert_eq!(decoded.len(), 0);
    }

    #[test]
    fn encode_roundtrips_cells_without_values() {
        let mut data = CellData::new();
        for index in 0..10 {
            data.insert(cell_of::<PersistableV>(index), persistable(index));
        }
        data.remove(&cell_of::<PersistableV>(3));
        data.remove(&cell_of::<PersistableV>(8));

        let (_, decoded) = roundtrip(&data);
        assert_eq!(
            decoded.cell_count(PersistableV::get_value_type_id()),
            Some(10)
        );
        assert_eq!(decoded.len(), 8);
        assert!(!decoded.contains_key(&cell_of::<PersistableV>(3)));
        assert!(!decoded.contains_key(&cell_of::<PersistableV>(8)));
        assert_eq!(value_of(&decoded, cell_of::<PersistableV>(9)), 9);
    }

    #[test]
    fn set_cell_counts_removes_cells_past_the_counts() {
        let mut data = CellData::new();
        for index in 0..4 {
            data.insert(cell_of::<PersistableV>(index), persistable(index));
        }
        data.insert(cell_of::<PersistableNeverV>(0), persistable_never(9));
        let ty = PersistableV::get_value_type_id();

        // Shrinking one value type and dropping the other removes their values.
        let removed = data.set_cell_counts(&[(ty, 2)]);
        assert_eq!(removed.len(), 3);
        assert_eq!(data.cell_count(ty), Some(2));
        assert_eq!(
            data.cell_count(PersistableNeverV::get_value_type_id()),
            None
        );
        assert_eq!(value_of(&data, cell_of::<PersistableV>(1)), 1);

        // Growing adds cells without values.
        assert!(data.set_cell_counts(&[(ty, 4)]).is_empty());
        assert_eq!(data.cell_count(ty), Some(4));
        assert!(!data.contains_key(&cell_of::<PersistableV>(3)));
        assert!(data.cell_counts_match(&[(ty, 4)]));
    }

    /// A `LazyField` is sized by its largest payload, 32 bytes. `InlineCells` stays within it only
    /// with `smallvec`'s `union` feature.
    #[cfg(target_pointer_width = "64")]
    #[test]
    fn cell_data_stays_small() {
        assert_eq!(size_of::<InlineCells>(), 24);
        assert_eq!(size_of::<CellData>(), 32);
    }

    #[test]
    fn drop_partial_on_empty_returns_empty() {
        let mut data = CellData::new();
        assert_eq!(data.drop_partial(), DropPartialOutcome::Empty);
    }
}
