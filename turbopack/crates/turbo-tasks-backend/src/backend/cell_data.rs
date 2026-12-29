//! Unified cell storage.
//!
//! Every task cell — whether its value type is bincode-serializable, hash-only,
//! derivable, or non-reconstructible — lives in a single `CellData` map keyed
//! by [`CellId`].

use std::{
    hash::BuildHasherDefault,
    ops::{Deref, DerefMut},
};

use auto_hash_map::{AutoMap, map::Entry};
use bincode::error::{DecodeError, EncodeError};
use rustc_hash::FxHasher;
use smallvec::SmallVec;
use turbo_bincode::{
    AnyEncodeFn, TurboBincodeDecode, TurboBincodeDecoder, TurboBincodeEncode, TurboBincodeEncoder,
    impl_decode_for_turbo_bincode_decode, impl_encode_for_turbo_bincode_encode, leb128,
};
use turbo_tasks::{
    CellId, Evictability, SharedReference, ShrinkToFit, ValueTypeId, ValueTypePersistence, registry,
};

use crate::backend::storage_schema::{DropPartial, DropPartialOutcome, MergeRestore};

/// The value is stored as [`SharedReference`] rather than
/// [`TypedSharedReference`](turbo_tasks::TypedSharedReference) because the `CellId` key already
/// carries the [`ValueTypeId`] — duplicating it in each map entry would
/// waste memory. Encode / decode recover the value type from the key.
/// Default inline size is 1 because this optimizes storage layout and a non-trivial number of tasks
/// have <=1 cells
type InnerMap = AutoMap<CellId, SharedReference, BuildHasherDefault<FxHasher>, 1>;

/// Map of cell id → shared reference, with bincode that filters out entries
/// whose value type has no bincode function.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CellData(InnerMap);

impl CellData {
    #[cfg(test)]
    pub fn new() -> Self {
        Self::default()
    }
}

impl MergeRestore for CellData {
    type Item = (CellId, SharedReference);
    fn merge_restore(&mut self, items: impl IntoIterator<Item = Self::Item>) {
        for (k, v) in items {
            match self.entry(k) {
                Entry::Vacant(e) => {
                    e.insert(v);
                }
                Entry::Occupied(_e) => {
                    // Residue exists for this CellId. Keep it; the in-memory
                    // value is more authoritative than the decoded one.
                    debug_assert!(
                        !matches!(
                            registry::get_value_type(k.type_id()).evictability,
                            Evictability::Always,
                        ),
                        "Found an evictable cell in a task we are restoring into: {}",
                        registry::get_value_type(k.type_id()).ty.name,
                    );
                }
            }
        }
    }
}

impl DropPartial for CellData {
    /// Drop cells whose value type is freely evictable, retain those that
    /// are not. Called by the macro-generated `TaskStorage::drop_partial`
    /// on the data-eviction path.
    ///
    /// Dropped (`Evictability::Always`): persistable cells (restored from
    /// disk on next access), skip cells (re-derived by re-running the task),
    /// and hash-only cells (re-derived; hash gates spurious invalidation).
    ///
    /// Retained:
    /// - `Evictability::Expensive` — re-derivation is non-trivial, prefer keeping in memory.
    /// - `Evictability::Never` — value type holds session-scoped state that must not leave memory
    ///   (`State<>` cells, file watchers, worker pools).
    fn drop_partial(&mut self) -> DropPartialOutcome {
        self.0.retain(|cell_id, _| {
            match registry::get_value_type(cell_id.type_id()).evictability {
                Evictability::Always => false,
                Evictability::Expensive | Evictability::Never => true,
            }
        });
        if self.0.is_empty() {
            return DropPartialOutcome::Empty;
        }
        self.shrink_to_fit();
        DropPartialOutcome::HasResidue
    }
}

impl IntoIterator for CellData {
    type Item = (CellId, SharedReference);
    type IntoIter = <InnerMap as IntoIterator>::IntoIter;

    fn into_iter(self) -> Self::IntoIter {
        self.0.into_iter()
    }
}

impl Deref for CellData {
    type Target = InnerMap;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl DerefMut for CellData {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}

impl ShrinkToFit for CellData {
    fn shrink_to_fit(&mut self) {
        self.0.shrink_to_fit();
    }
}

/// Persistable entries sorted on the stack before they are written; larger maps spill to the
/// heap. In a cold build of a large app (vercel-site), 96% of maps hold at most 4 persistable
/// cells.
const SORT_INLINE: usize = 4;

/// Whether `b` directly follows `a` in a run: same value type, next index.
fn continues_run(a: CellId, b: CellId) -> bool {
    a.type_id() == b.type_id() && b.index() == a.index() + 1
}

impl TurboBincodeEncode for CellData {
    /// Writes the persistable entries sorted by [`CellId`] and grouped into runs of one value type
    /// with consecutive indices:
    ///
    /// ```text
    /// run count                      LEB128
    /// per run:
    ///   value type id                LEB128
    ///   (len - 1) << 1 | has_start   LEB128
    ///   start index                  LEB128, only if has_start (otherwise the run starts at 0)
    ///   len encoded values
    /// ```
    ///
    /// A task allocates cell indices from a counter per value type, so a value type's cells almost
    /// always form a single run starting at 0, and its header is just the type id and the length.
    /// That's 3-4 bytes for the common single cell map, where a count and a fixed-width `CellId`
    /// per entry took 5. Each run also needs only one registry lookup on decode.
    ///
    /// Entries whose value type is `Skip` or `HashOnly` (no bincode codec) are skipped; they will
    /// be reconstructed on the next task execution after restore. Tasks using
    /// `skip_cell_serialization` omit this field before this encoder runs.
    fn encode(&self, encoder: &mut TurboBincodeEncoder) -> Result<(), EncodeError> {
        let mut entries: SmallVec<[(CellId, &SharedReference, AnyEncodeFn); SORT_INLINE]> = self
            .0
            .iter()
            .filter_map(|(cell, reference)| {
                match registry::get_value_type(cell.type_id()).persistence {
                    ValueTypePersistence::Persistable(encode_fn, _) => {
                        Some((*cell, reference, encode_fn))
                    }
                    _ => None,
                }
            })
            .collect();
        entries.sort_unstable_by_key(|(cell, ..)| *cell);
        let runs = || entries.chunk_by(|(a, ..), (b, ..)| continues_run(*a, *b));

        leb128::encode_u32(encoder, runs().count() as u32);
        for run in runs() {
            let (first, _, encode_fn) = run[0];
            leb128::encode_u32(encoder, *first.type_id() as u32);
            let start = first.index();
            // A run is at most `MAX_CELL_INDEX + 1` (2^22) long, so the shift can't overflow.
            leb128::encode_u32(encoder, ((run.len() as u32 - 1) << 1) | (start != 0) as u32);
            if start != 0 {
                leb128::encode_u32(encoder, start);
            }
            for (_, reference, _) in run {
                encode_fn(&*reference.0, encoder)?;
            }
        }
        Ok(())
    }
}

impl<Context> TurboBincodeDecode<Context> for CellData {
    /// Reads the runs written by [`CellData::encode`], looking up each run's bincode decode
    /// function once.
    ///
    /// Missing cell types — or cells whose value type isn't `Persistable` — are a decode error:
    /// the encoder filters them out, so they should not appear on the wire.
    fn decode(decoder: &mut TurboBincodeDecoder) -> Result<Self, DecodeError> {
        let runs = leb128::decode_u32(decoder)?;
        // Nearly every run is a single cell, so this is usually the exact size.
        let mut map =
            InnerMap::with_capacity_and_hasher(runs as usize, BuildHasherDefault::default());
        for _ in 0..runs {
            let type_id = u16::try_from(leb128::decode_u32(decoder)?)
                .ok()
                .filter(|id| *id <= CellId::MAX_VALUE_TYPE_ID)
                .and_then(ValueTypeId::new)
                .ok_or(DecodeError::Other("CellData has an invalid ValueTypeId"))?;
            let value_type = registry::get_value_type(type_id);
            let ValueTypePersistence::Persistable(_, decode_fn) = value_type.persistence else {
                return Err(DecodeError::OtherString(format!(
                    "cell of type {} has no bincode decoder",
                    value_type.ty.global_name
                )));
            };
            let len_and_flag = leb128::decode_u32(decoder)?;
            let len = (len_and_flag >> 1) + 1;
            let start = if len_and_flag & 1 != 0 {
                leb128::decode_u32(decoder)?
            } else {
                0
            };
            let end = start
                .checked_add(len)
                .filter(|end| *end <= CellId::MAX_CELL_INDEX + 1)
                .ok_or(DecodeError::Other(
                    "CellData run exceeds the cell index range",
                ))?;
            for index in start..end {
                let reference = decode_fn(decoder)?;
                if map.insert(CellId::new(type_id, index), reference).is_some() {
                    return Err(DecodeError::Other("CellData has overlapping runs"));
                }
            }
        }
        Ok(Self(map))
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
    fn encode_writes_dense_runs_without_indices() {
        let mut data = CellData::new();
        let (buf, decoded) = roundtrip(&data);
        assert_eq!(buf, [0]);
        assert!(decoded.is_empty());

        data.insert(cell_of::<PersistableV>(0), persistable(1));
        data.insert(cell_of::<PersistableV>(1), persistable(2));
        let (buf, decoded) = roundtrip(&data);
        // run count, type id, (len - 1) << 1, then the two values.
        let type_id = *PersistableV::get_value_type_id() as u32;
        let mut expected = Vec::new();
        let mut encoder = turbo_bincode::new_turbo_bincode_encoder(&mut expected);
        leb128::encode_u32(&mut encoder, 1);
        leb128::encode_u32(&mut encoder, type_id);
        leb128::encode_u32(&mut encoder, 1 << 1);
        assert_eq!(&buf[..expected.len()], &expected[..]);
        assert_eq!(value_of(&decoded, cell_of::<PersistableV>(1)), 2);
    }

    #[test]
    fn drop_partial_on_empty_returns_empty() {
        let mut data = CellData::new();
        assert_eq!(data.drop_partial(), DropPartialOutcome::Empty);
    }
}
