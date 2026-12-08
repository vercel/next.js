//! Compact encodings for a task's edge fields, selected per field with the `codec` attribute of
//! the `task_storage` schema.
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

use bincode::{de::Decoder, error::DecodeError};
use smallvec::SmallVec;
use turbo_bincode::{TurboBincodeEncoder, leb128};
use turbo_tasks::TaskId;

use crate::backend::counter_map::CounterValue;

/// Entries sorted on the stack before they are written; larger sets spill to the heap. In a cold
/// build of a large app (vercel-site), 97-99% of the sets of each task id edge field have at most
/// 16 entries, which is 64 bytes of ids or 128 bytes of (id, count) pairs.
const SORT_INLINE: usize = 16;

/// The most entries a decoded set allocates for up front. A set's length is written before its
/// entries, so a corrupt length would otherwise allocate for entries that aren't there before the
/// end of the input stops the decoding. Larger sets grow as they are read, and are shrunk to fit
/// at the end.
const MAX_PREALLOCATED: usize = 1 << 16;

/// Writes `len` sorted, distinct ids: the length, the first id, then each gap to the previous id
/// minus one (ids are distinct, so a gap is at least one).
fn encode_sorted_ids(
    ids: impl ExactSizeIterator<Item = u32>,
    encoder: &mut TurboBincodeEncoder<'_>,
) {
    leb128::encode_usize(encoder, ids.len());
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

/// Reads the length written by [`encode_sorted_ids`]. Rejects lengths a set can't hold.
fn decode_len<D: Decoder>(decoder: &mut D) -> Result<usize, DecodeError> {
    let len = leb128::decode_usize(decoder)?;
    if len >= u32::MAX as usize {
        return Err(DecodeError::Other("edge set too large"));
    }
    Ok(len)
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
        let len = decode_len(decoder)?;
        // The ids are distinct, so they are pushed without a lookup.
        let mut set = EdgeSet::with_capacity(len.min(MAX_PREALLOCATED));
        decode_sorted_ids(decoder, len, |id| set.push(id))?;
        if len > MAX_PREALLOCATED {
            set.shrink_to_fit();
        }
        Ok(set)
    }
}

/// A counter value of a [`task_id_counter_map`].
pub trait EncodedCount: CounterValue {
    /// The count most entries have, which the encoding leaves out.
    const ONE: Self;
    /// The count as an unsigned varint value, zero only for a zero count.
    fn to_encoded(self) -> u64;
    /// The inverse of [`EncodedCount::to_encoded`]. Rejects zero: a counter map has no entries
    /// with a zero count, so none are written.
    fn from_encoded(value: u64) -> Result<Self, DecodeError>;
}

impl EncodedCount for u32 {
    const ONE: Self = 1;
    fn to_encoded(self) -> u64 {
        self as u64
    }
    fn from_encoded(value: u64) -> Result<Self, DecodeError> {
        match u32::try_from(value) {
            Ok(0) => Err(DecodeError::Other("zero count")),
            Ok(count) => Ok(count),
            Err(_) => Err(DecodeError::Other("count overflows a u32")),
        }
    }
}

impl EncodedCount for i32 {
    const ONE: Self = 1;
    fn to_encoded(self) -> u64 {
        leb128::zigzag(self as i64)
    }
    fn from_encoded(value: u64) -> Result<Self, DecodeError> {
        match i32::try_from(leb128::unzigzag(value)) {
            Ok(0) => Err(DecodeError::Other("zero count")),
            Ok(count) => Ok(count),
            Err(_) => Err(DecodeError::Other("count overflows an i32")),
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
        leb128::encode_usize(encoder, exceptions);
        let mut next = 0;
        for (index, &(_, value)) in sorted.iter().enumerate() {
            if value != V::ONE {
                leb128::encode_usize(encoder, index - next);
                leb128::encode_u64(encoder, value.to_encoded());
                next = index + 1;
            }
        }
        sorted.len()
    }

    pub fn decode<V: EncodedCount, const INLINE: usize, D: Decoder>(
        decoder: &mut D,
    ) -> Result<CounterMap<TaskId, V, INLINE>, DecodeError> {
        let len = decode_len(decoder)?;
        let mut entries: SmallVec<[(TaskId, V); SORT_INLINE]> =
            SmallVec::with_capacity(len.min(MAX_PREALLOCATED));
        decode_sorted_ids(decoder, len, |id| entries.push((id, V::ONE)))?;
        let exceptions = leb128::decode_usize(decoder)?;
        let mut next = 0usize;
        for _ in 0..exceptions {
            let index = next
                .checked_add(leb128::decode_usize(decoder)?)
                .filter(|&index| index < len)
                .ok_or(DecodeError::Other("counter exception index out of range"))?;
            entries[index].1 = V::from_encoded(leb128::decode_u64(decoder)?)?;
            next = index + 1;
        }
        Ok(entries.into_iter().collect())
    }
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
        // More entries than are preallocated.
        roundtrip_set(&(1..=MAX_PREALLOCATED as u32 + 10).collect::<Vec<_>>());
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
        // A huge length with nothing after it fails at the end of the input.
        assert!(decode(&[0xff, 0xff, 0xff, 0xff, 0x0e]).is_err());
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
}
