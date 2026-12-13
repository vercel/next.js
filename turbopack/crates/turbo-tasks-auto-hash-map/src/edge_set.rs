//! A set for a task's dependency edges: a flat array of exactly its elements, inflated to a hash
//! table while it is being changed.
//!
//! A flat set stores exactly its elements: no empty buckets, control bytes or power-of-two rounding
//! as in a hash table. Lookups scan it.
//!
//! * Inflating is implicit: [`EdgeSet::insert`] and [`EdgeSet::remove`] switch an array of more
//!   than 32 elements to a hash table first, as more changes usually follow. [`EdgeSet::contains`]
//!   never changes the representation.
//! * Flattening is explicit: [`EdgeSet::shrink_to_fit`] turns a hash table back into an exactly
//!   sized array. The callers know when a batch of changes is done, e.g. when the owning task
//!   completes.
//! * [`EdgeSet::push`] adds an element the caller guarantees is new, without looking it up or
//!   inflating. A task's reverse edges are only added when the forward edge is new, so they are
//!   pushed.
//! * A set with an [`EdgeOrder`] can be switched to a sorted array with [`EdgeSet::make_sorted`],
//!   for range queries ([`EdgeSet::sorted_range`]). Only that call switches to it. The set then
//!   stays a sorted array through every change, including [`EdgeSet::shrink_to_fit`]: it never
//!   becomes a hash table again. Only clearing it, cloning it or decoding it gives a flat set.
//!
//! # Sorted form
//! A `Vec` whose first `sorted_len` elements (the prefix) are sorted by the [`EdgeOrder`], followed
//! by an unsorted tail, and a list of *displaced* positions in the prefix. The prefix elements at
//! the other positions (the intact ones) are strictly increasing.
//!
//! * Lookups binary search the intact elements, then scan the displaced elements and the tail.
//! * Insertions append to the tail.
//! * Removals swap the last element into the freed slot (`swap_remove`); a slot in the prefix that
//!   receives an element that way becomes displaced.
//! * When an insertion or removal would leave more tail and displaced elements together than
//!   `max(32, len / 64)` of the resulting length `len`, it first sorts the array again with the
//!   standard library's stable sort, which merges the still sorted runs. So does a range query
//!   preparation ([`EdgeSet::make_sorted`]).
//! * A displaced probe in a binary search moves to the nearest intact position.
//!
//! # Representation
//! * A [`TinyVec`] with a `u32` length: up to `INLINE` elements inline, then a heap array.
//! * Or, while inflated or sorted, a boxed hash table or sorted array. The `TinyVec`'s non-zero
//!   length leaves room for the enum's discriminant, so this costs no space.
//!
//! The encoded form (the length, then the elements) is the same as an [`AutoSet`]'s.
//!
//! [`AutoSet`]: crate::AutoSet

use std::{
    cmp::Ordering,
    fmt::{self, Debug},
    hash::{BuildHasherDefault, Hash},
    iter::FusedIterator,
    marker::PhantomData,
    slice, vec,
};

use bincode::{
    Decode, Encode,
    de::Decoder,
    enc::Encoder,
    error::{DecodeError, EncodeError},
    impl_borrow_decode,
};
use hashbrown::HashMap;
use rustc_hash::FxHasher;
use shrink_to_fit::ShrinkToFit;

use crate::{TinyVec, tiny_vec};

/// The hash table form. A map, as only hashbrown's maps report their allocation size.
type Table<T> = HashMap<T, (), BuildHasherDefault<FxHasher>>;

/// The largest number of elements a set can hold.
const MAX_LEN: usize = u32::MAX as usize - 1;
/// An array of at most this many elements is scanned rather than inflated.
const MAX_SCANNED_LEN: usize = 32;

/// The flat form.
type Array<T, const INLINE: usize> = TinyVec<T, INLINE, MAX_LEN, u32>;

/// The order of an [`EdgeSet`]'s elements while it is sorted, see [`EdgeSet::make_sorted`].
///
/// Implemented by a marker type, so a set's order can differ from its elements' [`Ord`] (or the
/// elements don't need to implement [`Ord`] at all). It must be a total order consistent with the
/// elements' [`Eq`].
pub trait EdgeOrder<T> {
    /// Whether this is an order at all: `false` only for [`Unordered`].
    const ORDERED: bool = true;

    fn cmp(a: &T, b: &T) -> Ordering;
}

/// The default [`EdgeOrder`] of an [`EdgeSet`]: none. Such a set is never sorted:
/// [`EdgeSet::make_sorted`] panics.
pub enum Unordered {}

impl<T> EdgeOrder<T> for Unordered {
    const ORDERED: bool = false;

    fn cmp(_: &T, _: &T) -> Ordering {
        unreachable!("an `EdgeSet` without an `EdgeOrder` is never sorted")
    }
}

/// The most unsorted elements (tail plus displaced) a sorted array of `len` elements keeps before
/// it is sorted again.
fn max_unsorted(len: usize) -> usize {
    (len / 64).max(MAX_SCANNED_LEN)
}

/// The sorted form, see the module docs.
struct Sorted<T> {
    elements: Vec<T>,
    /// The length of the prefix whose intact elements are sorted.
    sorted_len: usize,
    /// The displaced positions in the prefix, unique and below `sorted_len`.
    displaced: Vec<usize>,
    /// One bit per prefix position, set for the displaced ones. Empty while nothing is displaced.
    displaced_bits: Vec<u64>,
}

impl<T: Copy + Eq> Sorted<T> {
    fn new<O: EdgeOrder<T>>(mut elements: Vec<T>) -> Self {
        elements.sort_by(O::cmp);
        let sorted_len = elements.len();
        Self {
            elements,
            sorted_len,
            displaced: Vec::new(),
            displaced_bits: Vec::new(),
        }
    }

    fn len(&self) -> usize {
        self.elements.len()
    }

    /// The tail plus the displaced elements.
    fn unsorted(&self) -> usize {
        self.elements.len() - self.sorted_len + self.displaced.len()
    }

    fn is_clean(&self) -> bool {
        self.sorted_len == self.elements.len() && self.displaced.is_empty()
    }

    fn is_displaced(&self, at: usize) -> bool {
        self.displaced_bits
            .get(at / 64)
            .is_some_and(|word| word & (1 << (at % 64)) != 0)
    }

    fn displace(&mut self, at: usize) {
        debug_assert!(at < self.sorted_len);
        if self.displaced_bits.is_empty() {
            self.displaced_bits = vec![0; self.sorted_len.div_ceil(64)];
        }
        let word = &mut self.displaced_bits[at / 64];
        if *word & (1 << (at % 64)) == 0 {
            *word |= 1 << (at % 64);
            self.displaced.push(at);
        }
    }

    fn undisplace(&mut self, at: usize) {
        if self.is_displaced(at) {
            self.displaced_bits[at / 64] &= !(1 << (at % 64));
            let index = self
                .displaced
                .iter()
                .position(|&d| d == at)
                .expect("a displaced position is listed");
            self.displaced.swap_remove(index);
        }
    }

    /// Sorts all elements again, emptying the tail and the displaced positions.
    fn sort<O: EdgeOrder<T>>(&mut self) {
        if self.is_clean() {
            return;
        }
        // Until the sort returns, all elements count as unsorted (the tail), so a panicking
        // comparison leaves a valid (if unsorted) set: the sort keeps every element, but not
        // necessarily at its position.
        self.sorted_len = 0;
        self.displaced = Vec::new();
        self.displaced_bits = Vec::new();
        // The stable sort merges runs, so the still sorted parts of the prefix are cheap.
        self.elements.sort_by(O::cmp);
        self.sorted_len = self.elements.len();
    }

    /// The intact position nearest to `mid` in `low..high` (the one after `mid` on a tie), or
    /// `None` if all of them are displaced.
    fn nearest_intact(&self, low: usize, mid: usize, high: usize) -> Option<usize> {
        let mut distance = 0;
        loop {
            let after = mid + distance;
            let before = mid.checked_sub(distance).filter(|&at| at >= low);
            if after >= high && before.is_none() {
                return None;
            }
            if after < high && !self.is_displaced(after) {
                return Some(after);
            }
            if let Some(before) = before
                && !self.is_displaced(before)
            {
                return Some(before);
            }
            distance += 1;
        }
    }

    /// The position of `value` among the intact prefix elements. Only intact elements are
    /// compared: a probe at a displaced position moves to the nearest intact position in the
    /// search range, and a range without one ends the search.
    fn search_intact<O: EdgeOrder<T>>(&self, value: &T) -> Option<usize> {
        let (mut low, mut high) = (0, self.sorted_len);
        while low < high {
            let mid = low + (high - low) / 2;
            let probe = self.nearest_intact(low, mid, high)?;
            match O::cmp(&self.elements[probe], value) {
                Ordering::Equal => return Some(probe),
                Ordering::Less => low = probe + 1,
                Ordering::Greater => high = probe,
            }
        }
        None
    }

    /// The position of `value`: among the intact prefix elements, the displaced ones or the tail.
    fn position<O: EdgeOrder<T>>(&self, value: &T) -> Option<usize> {
        self.search_intact::<O>(value)
            .or_else(|| {
                self.displaced
                    .iter()
                    .copied()
                    .find(|&at| self.elements[at] == *value)
            })
            .or_else(|| {
                self.elements[self.sorted_len..]
                    .iter()
                    .position(|v| v == value)
                    .map(|at| self.sorted_len + at)
            })
    }

    /// Appends `value`, which isn't in the set, to the tail. Sorts first if the tail would exceed
    /// [`max_unsorted`] of the new length.
    fn push<O: EdgeOrder<T>>(&mut self, value: T) {
        if self.unsorted() + 1 > max_unsorted(self.len() + 1) {
            self.sort::<O>();
        }
        self.elements.push(value);
    }

    /// The number of unsorted elements after removing the element at `at`, see
    /// [`Self::remove_at`].
    fn unsorted_after_removing(&self, at: usize) -> usize {
        let last = self.elements.len() - 1;
        let mut sorted_len = self.sorted_len;
        let mut displaced = self.displaced.len();
        if last < sorted_len {
            sorted_len -= 1;
            if self.is_displaced(last) {
                displaced -= 1;
            }
        }
        if at != last && at < sorted_len && !self.is_displaced(at) {
            displaced += 1;
        }
        last - sorted_len + displaced
    }

    /// Removes `value`. Sorts first if the removal would leave more than [`max_unsorted`] of the
    /// new length unsorted.
    fn remove<O: EdgeOrder<T>>(&mut self, value: &T) -> bool {
        let Some(mut at) = self.position::<O>(value) else {
            return false;
        };
        if self.unsorted_after_removing(at) > max_unsorted(self.len() - 1) {
            self.sort::<O>();
            at = self
                .position::<O>(value)
                .expect("sorting keeps every element");
        }
        self.remove_at(at);
        true
    }

    /// Removes the element at `at` by moving the last element into its slot.
    fn remove_at(&mut self, at: usize) {
        let last = self.elements.len() - 1;
        // The last element moves into the freed slot, unless it is the removed one.
        self.elements.swap_remove(at);
        if last < self.sorted_len {
            // The tail was empty: the last prefix position is gone.
            self.sorted_len -= 1;
            self.undisplace(last);
        }
        if at != last && at < self.sorted_len {
            self.displace(at);
        }
        if self.displaced.is_empty() {
            self.displaced_bits = Vec::new();
        }
    }

    /// Checks the invariant (tests only).
    #[cfg(test)]
    fn check<O: EdgeOrder<T>>(&self) {
        assert!(self.sorted_len <= self.elements.len());
        let mut listed = self.displaced.clone();
        listed.sort_unstable();
        listed.dedup();
        assert_eq!(
            listed.len(),
            self.displaced.len(),
            "unique displaced positions"
        );
        for at in 0..self.sorted_len {
            assert_eq!(self.is_displaced(at), listed.binary_search(&at).is_ok());
        }
        assert!(self.displaced.iter().all(|&at| at < self.sorted_len));
        let intact: Vec<&T> = (0..self.sorted_len)
            .filter(|&at| !self.is_displaced(at))
            .map(|at| &self.elements[at])
            .collect();
        assert!(
            intact
                .windows(2)
                .all(|pair| O::cmp(pair[0], pair[1]) == Ordering::Less),
            "intact prefix elements are strictly increasing"
        );
    }
}

/// A set of `Copy` values for a task's dependency edges, see the module docs. `O` is the order of
/// the set while it is sorted, see [`EdgeSet::make_sorted`].
pub struct EdgeSet<T, const INLINE: usize = 0, O = Unordered>(
    Repr<T, INLINE>,
    PhantomData<fn() -> O>,
);

enum Repr<T, const INLINE: usize> {
    Flat(Array<T, INLINE>),
    /// Behind one box for both, so the enum fits in the `TinyVec`'s single niche.
    Boxed(Box<Boxed<T>>),
}

enum Boxed<T> {
    Hashed(Table<T>),
    Sorted(Sorted<T>),
}

impl<T, const INLINE: usize, O> Default for EdgeSet<T, INLINE, O> {
    fn default() -> Self {
        Self::new()
    }
}

/// An iterator over an [`EdgeSet`]'s elements, in no particular order.
pub enum Iter<'a, T> {
    Slice(slice::Iter<'a, T>),
    Table(hashbrown::hash_map::Keys<'a, T, ()>),
}

impl<'a, T> Iterator for Iter<'a, T> {
    type Item = &'a T;

    #[inline]
    fn next(&mut self) -> Option<&'a T> {
        match self {
            Iter::Slice(iter) => iter.next(),
            Iter::Table(iter) => iter.next(),
        }
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        match self {
            Iter::Slice(iter) => iter.size_hint(),
            Iter::Table(iter) => iter.size_hint(),
        }
    }
}

impl<T> ExactSizeIterator for Iter<'_, T> {}

// All inner iterators are fused.
impl<T> FusedIterator for Iter<'_, T> {}

impl<T> Clone for Iter<'_, T> {
    fn clone(&self) -> Self {
        match self {
            Iter::Slice(iter) => Iter::Slice(iter.clone()),
            Iter::Table(iter) => Iter::Table(iter.clone()),
        }
    }
}

impl<T, const INLINE: usize, O> EdgeSet<T, INLINE, O> {
    pub const fn new() -> Self {
        Self(Repr::Flat(TinyVec::new()), PhantomData)
    }

    /// An empty flat set with room for `capacity` elements. Building a set of known distinct
    /// elements with [`EdgeSet::push`] from it gives an exactly sized array, like decoding does.
    pub fn with_capacity(capacity: usize) -> Self {
        Self(Repr::Flat(Array::with_capacity(capacity)), PhantomData)
    }

    fn from_repr(repr: Repr<T, INLINE>) -> Self {
        Self(repr, PhantomData)
    }

    #[inline]
    fn is_hashed(&self) -> bool {
        matches!(&self.0, Repr::Boxed(boxed) if matches!(**boxed, Boxed::Hashed(_)))
    }

    /// Whether the elements are in a hash table, i.e. the set is inflated.
    pub fn is_hash_table(&self) -> bool {
        self.is_hashed()
    }

    /// Whether the elements are in a sorted array, see [`EdgeSet::make_sorted`].
    pub fn is_sorted(&self) -> bool {
        matches!(&self.0, Repr::Boxed(boxed) if matches!(**boxed, Boxed::Sorted(_)))
    }

    #[inline]
    pub fn len(&self) -> usize {
        match &self.0 {
            Repr::Flat(array) => array.len(),
            Repr::Boxed(boxed) => match &**boxed {
                Boxed::Hashed(table) => table.len(),
                Boxed::Sorted(sorted) => sorted.elements.len(),
            },
        }
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The capacity of the heap array, or `0` otherwise.
    fn heap_capacity(&self) -> usize {
        match &self.0 {
            Repr::Flat(array) if array.capacity() > INLINE => array.capacity(),
            _ => 0,
        }
    }

    pub fn iter(&self) -> Iter<'_, T> {
        match &self.0 {
            Repr::Flat(array) => Iter::Slice(array.iter()),
            Repr::Boxed(boxed) => match &**boxed {
                Boxed::Hashed(table) => Iter::Table(table.keys()),
                Boxed::Sorted(sorted) => Iter::Slice(sorted.elements.iter()),
            },
        }
    }

    pub fn clear(&mut self) {
        *self = Self::new();
    }
}

impl<T: Copy + Eq + Hash, const INLINE: usize, O: EdgeOrder<T>> EdgeSet<T, INLINE, O> {
    /// Bytes this set owns on the heap. Excludes heap memory owned by the elements.
    pub fn heap_size(&self) -> usize {
        match &self.0 {
            Repr::Flat(_) => self.heap_capacity() * size_of::<T>(),
            Repr::Boxed(boxed) => {
                size_of::<Boxed<T>>()
                    + match &**boxed {
                        Boxed::Hashed(table) => table.allocation_size(),
                        Boxed::Sorted(sorted) => {
                            sorted.elements.capacity() * size_of::<T>()
                                + sorted.displaced.capacity() * size_of::<usize>()
                                + sorted.displaced_bits.capacity() * size_of::<u64>()
                        }
                    }
            }
        }
    }

    /// Entry slots in the heap allocation: the array's capacity (also of a sorted array) or the
    /// hash table's buckets.
    pub fn heap_slots(&self) -> usize {
        match &self.0 {
            Repr::Flat(_) => self.heap_capacity(),
            Repr::Boxed(boxed) => match &**boxed {
                Boxed::Hashed(table) => match table.capacity() {
                    0 => 0,
                    capacity if capacity < 8 => capacity + 1,
                    capacity => capacity / 7 * 8,
                },
                Boxed::Sorted(sorted) => sorted.elements.capacity(),
            },
        }
    }

    /// Whether `value` is in the set: a hash lookup while inflated, a binary search and a scan of
    /// the unsorted elements while sorted, a scan otherwise.
    pub fn contains(&self, value: &T) -> bool {
        match &self.0 {
            Repr::Flat(array) => array.contains(value),
            Repr::Boxed(boxed) => match &**boxed {
                Boxed::Hashed(table) => table.contains_key(value),
                Boxed::Sorted(sorted) => sorted.position::<O>(value).is_some(),
            },
        }
    }

    /// Switches a large array to a hash table, ahead of a run of lookups. Small arrays stay
    /// arrays: scanning them is about as fast. A sorted set stays sorted. [`Self::insert`] and
    /// [`Self::remove`] do this themselves.
    pub fn inflate(&mut self) {
        if let Repr::Flat(array) = &self.0
            && array.len() > MAX_SCANNED_LEN
        {
            let mut table = Table::with_capacity_and_hasher(array.len(), Default::default());
            table.extend(array.iter().map(|&value| (value, ())));
            self.0 = Repr::Boxed(Box::new(Boxed::Hashed(table)));
        }
    }

    /// Switches the set to an array sorted by `O`, or sorts a sorted set's unsorted elements
    /// again, for [`Self::sorted_range`]. The set stays sorted through every change (it is never
    /// inflated again), until it is cleared. The previous array or hash table is freed before
    /// this returns.
    ///
    /// # Panics
    ///
    /// If `O` is [`Unordered`].
    pub fn make_sorted(&mut self) {
        assert!(
            O::ORDERED,
            "an `EdgeSet` without an `EdgeOrder` is never sorted"
        );
        let elements: Vec<T> = match &mut self.0 {
            Repr::Flat(array) => array.iter().copied().collect(),
            Repr::Boxed(boxed) => match &mut **boxed {
                Boxed::Hashed(table) => table.keys().copied().collect(),
                Boxed::Sorted(sorted) => {
                    sorted.sort::<O>();
                    return;
                }
            },
        };
        self.0 = Repr::Boxed(Box::new(Boxed::Sorted(Sorted::new::<O>(elements))));
    }

    /// The elements from `from` to `to` (both inclusive) in the set's order, or `None` unless the
    /// set is sorted and has no unsorted elements (see [`Self::make_sorted`]).
    ///
    /// # Panics
    ///
    /// If the range is returned and `from` is after `to`.
    pub fn sorted_range(&self, from: T, to: T) -> Option<impl Iterator<Item = &T> + '_> {
        let Repr::Boxed(boxed) = &self.0 else {
            return None;
        };
        let Boxed::Sorted(sorted) = &**boxed else {
            return None;
        };
        if !sorted.is_clean() {
            return None;
        }
        assert!(
            O::cmp(&from, &to) != Ordering::Greater,
            "range bounds out of order"
        );
        let elements = &sorted.elements;
        let start = elements.partition_point(|v| O::cmp(v, &from) == Ordering::Less);
        let end = elements.partition_point(|v| O::cmp(v, &to) != Ordering::Greater);
        Some(elements[start..end].iter())
    }

    /// Adds `value`, returning whether it was not in the set yet. Looks it up first, inflating a
    /// large flat array.
    pub fn insert(&mut self, value: T) -> bool {
        self.inflate();
        match &mut self.0 {
            Repr::Flat(array) => {
                if array.contains(&value) {
                    return false;
                }
                array.push(value);
                true
            }
            Repr::Boxed(boxed) => match &mut **boxed {
                Boxed::Hashed(table) => table.insert(value, ()).is_none(),
                Boxed::Sorted(sorted) => {
                    if sorted.position::<O>(&value).is_some() {
                        return false;
                    }
                    sorted.push::<O>(value);
                    true
                }
            },
        }
    }

    /// Adds `value`, which the caller guarantees isn't in the set yet, without looking for it or
    /// inflating the set. Debug builds check this where it is cheap.
    pub fn push(&mut self, value: T) {
        match &mut self.0 {
            Repr::Flat(array) => {
                debug_assert!(
                    array.len() > MAX_SCANNED_LEN * 2 || !array.contains(&value),
                    "EdgeSet::push of a value that is already in the set"
                );
                array.push(value);
            }
            Repr::Boxed(boxed) => match &mut **boxed {
                Boxed::Hashed(table) => {
                    let new = table.insert(value, ()).is_none();
                    debug_assert!(new, "EdgeSet::push of a value that is already in the set");
                }
                Boxed::Sorted(sorted) => {
                    debug_assert!(
                        sorted.position::<O>(&value).is_none(),
                        "EdgeSet::push of a value that is already in the set"
                    );
                    sorted.push::<O>(value);
                }
            },
        }
    }

    /// Removes `value`, returning whether it was in the set. Inflates a large flat array first.
    pub fn remove(&mut self, value: &T) -> bool {
        self.inflate();
        match &mut self.0 {
            Repr::Flat(array) => {
                let Some(at) = array.iter().position(|v| v == value) else {
                    return false;
                };
                array.swap_remove(at);
                true
            }
            Repr::Boxed(boxed) => match &mut **boxed {
                Boxed::Hashed(table) => table.remove(value).is_some(),
                Boxed::Sorted(sorted) => sorted.remove::<O>(value),
            },
        }
    }

    /// Adds each value, like [`Self::insert`].
    pub fn extend(&mut self, iter: impl IntoIterator<Item = T>) {
        for value in iter {
            self.insert(value);
        }
    }

    /// Keeps only the elements for which `keep` returns true. A sorted set is sorted again first,
    /// so it stays sorted.
    pub fn retain(&mut self, mut keep: impl FnMut(&T) -> bool) {
        match &mut self.0 {
            Repr::Flat(array) => {
                let elements = array.as_mut_slice();
                let mut kept = 0;
                for i in 0..elements.len() {
                    let value = elements[i];
                    if keep(&value) {
                        elements[kept] = value;
                        kept += 1;
                    }
                }
                // The elements are `Copy`, so dropping the tail needs no destructors.
                array.set_len(kept);
            }
            Repr::Boxed(boxed) => match &mut **boxed {
                Boxed::Hashed(table) => table.retain(|value, ()| keep(value)),
                Boxed::Sorted(sorted) => {
                    sorted.sort::<O>();
                    // `Vec::retain` keeps the order. Until it returns, all elements count as
                    // unsorted, so a panicking `keep` leaves a valid (if unsorted) set.
                    sorted.sorted_len = 0;
                    sorted.elements.retain(|value| keep(value));
                    sorted.sorted_len = sorted.elements.len();
                }
            },
        }
    }

    /// Flattens a hash table into an exactly sized array, and drops an array's spare capacity,
    /// moving the elements inline if they fit. A sorted set is sorted again and stays sorted,
    /// with its spare capacity dropped.
    pub fn shrink_to_fit(&mut self) {
        match &mut self.0 {
            Repr::Flat(array) => array.shrink_to_fit(),
            Repr::Boxed(boxed) => match &mut **boxed {
                Boxed::Sorted(sorted) => {
                    sorted.sort::<O>();
                    sorted.elements.shrink_to_fit();
                }
                Boxed::Hashed(_) => {
                    let mut array = Array::with_capacity(self.len());
                    array.extend(self.iter().copied());
                    self.0 = Repr::Flat(array);
                }
            },
        }
    }

    /// Checks the invariant of a sorted set (tests only).
    #[cfg(test)]
    fn check_sorted(&self) {
        if let Repr::Boxed(boxed) = &self.0
            && let Boxed::Sorted(sorted) = &**boxed
        {
            sorted.check::<O>();
        }
    }
}

impl<T: Copy + Eq + Hash, const INLINE: usize, O: EdgeOrder<T>> Clone for EdgeSet<T, INLINE, O> {
    /// A flat, exactly sized copy.
    fn clone(&self) -> Self {
        let mut array = Array::with_capacity(self.len());
        array.extend(self.iter().copied());
        Self::from_repr(Repr::Flat(array))
    }
}

impl<T: Debug, const INLINE: usize, O> Debug for EdgeSet<T, INLINE, O> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_set().entries(self.iter()).finish()
    }
}

impl<T: Copy + Eq + Hash, const INLINE: usize, O: EdgeOrder<T>> PartialEq
    for EdgeSet<T, INLINE, O>
{
    fn eq(&self, other: &Self) -> bool {
        self.len() == other.len() && self.iter().all(|value| other.contains(value))
    }
}

impl<T: Copy + Eq + Hash, const INLINE: usize, O: EdgeOrder<T>> Eq for EdgeSet<T, INLINE, O> {}

impl<T: Copy + Eq + Hash, const INLINE: usize, O: EdgeOrder<T>> FromIterator<T>
    for EdgeSet<T, INLINE, O>
{
    /// Adds each value, like [`EdgeSet::insert`], and shrinks the result to fit. Presized from
    /// the iterator's lower size bound: as a hash table if inserting that many would inflate the
    /// set anyway.
    fn from_iter<I: IntoIterator<Item = T>>(iter: I) -> Self {
        let iter = iter.into_iter();
        let (lower, _) = iter.size_hint();
        let mut set = Self::from_repr(if lower > MAX_SCANNED_LEN {
            Repr::Boxed(Box::new(Boxed::Hashed(Table::with_capacity_and_hasher(
                lower,
                Default::default(),
            ))))
        } else {
            Repr::Flat(Array::with_capacity(lower))
        });
        set.extend(iter);
        set.shrink_to_fit();
        set
    }
}

impl<'a, T, const INLINE: usize, O> IntoIterator for &'a EdgeSet<T, INLINE, O> {
    type Item = &'a T;
    type IntoIter = Iter<'a, T>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

impl<T: Copy, const INLINE: usize, O> IntoIterator for EdgeSet<T, INLINE, O> {
    type Item = T;
    type IntoIter = IntoIter<T, INLINE>;

    fn into_iter(self) -> Self::IntoIter {
        IntoIter(match self.0 {
            Repr::Flat(array) => IntoIterInner::Array(array.into_iter()),
            Repr::Boxed(boxed) => match *boxed {
                Boxed::Hashed(table) => IntoIterInner::Table(table.into_keys()),
                Boxed::Sorted(sorted) => IntoIterInner::Vec(sorted.elements.into_iter()),
            },
        })
    }
}

/// An owning iterator over an [`EdgeSet`]'s elements, in no particular order.
pub struct IntoIter<T, const INLINE: usize>(IntoIterInner<T, INLINE>);

enum IntoIterInner<T, const INLINE: usize> {
    Array(tiny_vec::IntoIter<T, INLINE, MAX_LEN, u32>),
    Table(hashbrown::hash_map::IntoKeys<T, ()>),
    Vec(vec::IntoIter<T>),
}

impl<T: Copy, const INLINE: usize> Iterator for IntoIter<T, INLINE> {
    type Item = T;

    #[inline]
    fn next(&mut self) -> Option<T> {
        match &mut self.0 {
            IntoIterInner::Array(iter) => iter.next(),
            IntoIterInner::Table(keys) => keys.next(),
            IntoIterInner::Vec(iter) => iter.next(),
        }
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        match &self.0 {
            IntoIterInner::Array(iter) => iter.size_hint(),
            IntoIterInner::Table(keys) => keys.size_hint(),
            IntoIterInner::Vec(iter) => iter.size_hint(),
        }
    }
}

impl<T: Copy, const INLINE: usize> ExactSizeIterator for IntoIter<T, INLINE> {}

// All inner iterators are fused.
impl<T: Copy, const INLINE: usize> FusedIterator for IntoIter<T, INLINE> {}

impl<T: Copy + Eq + Hash, const INLINE: usize, O: EdgeOrder<T>> ShrinkToFit
    for EdgeSet<T, INLINE, O>
{
    fn shrink_to_fit(&mut self) {
        EdgeSet::shrink_to_fit(self);
    }
}

impl<T: Encode, const INLINE: usize, O> Encode for EdgeSet<T, INLINE, O> {
    fn encode<E: Encoder>(&self, encoder: &mut E) -> Result<(), EncodeError> {
        self.len().encode(encoder)?;
        for value in self.iter() {
            value.encode(encoder)?;
        }
        Ok(())
    }
}

impl<Context, T: Decode<Context> + Copy + Eq + Hash, const INLINE: usize, O> Decode<Context>
    for EdgeSet<T, INLINE, O>
{
    fn decode<D: Decoder<Context = Context>>(decoder: &mut D) -> Result<Self, DecodeError> {
        let len = usize::decode(decoder)?;
        if len > MAX_LEN {
            return Err(DecodeError::Other("EdgeSet too large"));
        }
        decoder.claim_container_read::<T>(len)?;
        // An encoded set holds distinct elements, so they are appended without a lookup, into an
        // allocation of exactly their number.
        let mut array = Array::with_capacity(len);
        for _ in 0..len {
            array.push(T::decode(decoder)?);
        }
        Ok(Self::from_repr(Repr::Flat(array)))
    }
}

impl_borrow_decode!(
    EdgeSet<T, INLINE, O>,
    T: Decode<__Context> + Copy + Eq + Hash,
    const INLINE: usize,
    O,
);
#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use super::*;

    struct Lcg(u64);

    impl Lcg {
        fn next(&mut self, bound: u32) -> u32 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ((self.0 >> 33) % bound as u64) as u32
        }
    }

    fn sorted<const INLINE: usize, O: EdgeOrder<u32>>(set: &EdgeSet<u32, INLINE, O>) -> Vec<u32> {
        let mut elements: Vec<u32> = set.iter().copied().collect();
        elements.sort_unstable();
        elements
    }

    /// Orders values by their residue modulo 16, then by value, so the values with one residue
    /// form a contiguous range, like the dependents of one cell and key.
    enum ByResidue {}

    const RESIDUES: u32 = 16;

    impl EdgeOrder<u32> for ByResidue {
        fn cmp(a: &u32, b: &u32) -> Ordering {
            (a % RESIDUES, a).cmp(&(b % RESIDUES, b))
        }
    }

    /// The model's values with residue `residue`, via `sorted_range` on a sorted set (sorting its
    /// unsorted elements first, like `update_cell` does).
    fn check_ranges<const INLINE: usize>(
        set: &mut EdgeSet<u32, INLINE, ByResidue>,
        model: &BTreeSet<u32>,
        range: u32,
    ) {
        set.make_sorted();
        set.check_sorted();
        for residue in 0..RESIDUES {
            let last = (range.saturating_sub(1) / RESIDUES) * RESIDUES + residue;
            let found: Vec<u32> = set
                .sorted_range(residue, last.max(residue))
                .expect("the set is sorted")
                .copied()
                .collect();
            let expected: Vec<u32> = model
                .iter()
                .copied()
                .filter(|v| v % RESIDUES == residue)
                .collect();
            assert_eq!(found, expected);
        }
    }

    /// Random operations checked against a `BTreeSet`. With an order, operation 9 sometimes
    /// switches the set to its sorted form, which must last until it is cleared, and
    /// `check_ranges` (if given) checks range queries once in a while.
    fn random_ops<const INLINE: usize, O: EdgeOrder<u32>>(
        seed: u64,
        ops: usize,
        range: u32,
        mut check_ranges: impl FnMut(&mut EdgeSet<u32, INLINE, O>, &BTreeSet<u32>),
    ) {
        let mut rng = Lcg(seed);
        let mut set = EdgeSet::<u32, INLINE, O>::new();
        let mut model = BTreeSet::new();
        let mut is_sorted = false;
        for op in 0..ops {
            let value = rng.next(range);
            match rng.next(12) {
                0..3 => assert_eq!(set.insert(value), model.insert(value)),
                3..6 => {
                    // `push` callers only add values that aren't in the set yet.
                    if model.insert(value) {
                        set.push(value);
                    }
                }
                6..8 => assert_eq!(set.remove(&value), model.remove(&value)),
                8 if rng.next(8) == 0 => {
                    set.retain(|v| v % 7 != value % 7);
                    model.retain(|v| v % 7 != value % 7);
                }
                9 if O::ORDERED && rng.next(2) == 0 => {
                    set.make_sorted();
                    is_sorted = true;
                }
                9 => set.inflate(),
                10 if rng.next(64) == 0 => {
                    set.clear();
                    model.clear();
                    is_sorted = false;
                }
                _ => {
                    if rng.next(4) == 0 {
                        set.shrink_to_fit();
                    }
                }
            }
            assert_eq!(set.is_sorted(), is_sorted, "never leaves the sorted form");
            assert!(!(is_sorted && set.is_hashed()));
            if op % 16 == 0 {
                set.check_sorted();
            }
            if is_sorted && op % 64 == 0 {
                check_ranges(&mut set, &model);
            }
            assert_eq!(set.contains(&value), model.contains(&value));
            assert_eq!(set.len(), model.len());
            if op % 16 == 0 {
                assert!(sorted(&set).iter().eq(model.iter()));
                // Every element is found, wherever it is.
                assert!(model.iter().all(|v| set.contains(v)));
            }
        }
        assert!(sorted(&set).iter().eq(model.iter()));
        assert_eq!(set.clone(), set);
        assert!(!set.clone().is_sorted());
        let mut owned: Vec<_> = set.clone().into_iter().collect();
        owned.sort_unstable();
        assert!(owned.iter().eq(model.iter()));
        set.shrink_to_fit();
        assert!(!set.is_hashed());
        assert_eq!(
            set.is_sorted(),
            is_sorted,
            "shrinking keeps a sorted set sorted"
        );
        if set.len() > INLINE {
            assert_eq!(set.heap_slots(), set.len());
        } else {
            assert!(!(set.heap_capacity() > 0));
        }
        assert!(sorted(&set).iter().eq(model.iter()));
    }

    #[test]
    fn matches_a_btree_set() {
        let ops = if cfg!(miri) { 400 } else { 20_000 };
        for seed in 0..4 {
            random_ops::<0, Unordered>(seed, ops, 300, |_, _| {});
            random_ops::<3, Unordered>(seed, ops, 40, |_, _| {});
            random_ops::<4, Unordered>(seed, ops, 2000, |_, _| {});
            random_ops::<6, Unordered>(seed, ops, 2000, |_, _| {});
        }
    }

    #[test]
    fn sorted_matches_a_btree_set() {
        let ops = if cfg!(miri) { 400 } else { 20_000 };
        for seed in 0..8 {
            random_ops::<0, ByResidue>(seed, ops, 300, |set, model| check_ranges(set, model, 300));
            random_ops::<1, ByResidue>(seed, ops, 5000, |set, model| {
                check_ranges(set, model, 5000)
            });
        }
    }

    /// Mostly removals and insertions on a large sorted set: many displaced positions and a long
    /// tail, re-sorted by the bound, checked against the model after each operation.
    #[test]
    fn sorted_with_many_displaced_matches_a_btree_set() {
        let (n, ops) = if cfg!(miri) {
            (300, 600)
        } else {
            (6400, 20_000)
        };
        for seed in 0..4 {
            let mut rng = Lcg(seed);
            let mut set: EdgeSet<u32, 1, ByResidue> = EdgeSet::new();
            for value in 0..n {
                set.push(value);
            }
            let mut model: BTreeSet<u32> = (0..n).collect();
            set.make_sorted();
            for op in 0..ops {
                let value = rng.next(2 * n);
                if rng.next(3) == 0 {
                    assert_eq!(set.insert(value), model.insert(value));
                } else {
                    assert_eq!(set.remove(&value), model.remove(&value));
                }
                if op % 16 == 0 {
                    set.check_sorted();
                }
                assert!(set.is_sorted());
                assert_eq!(set.len(), model.len());
                assert_eq!(set.contains(&value), model.contains(&value));
                if op % 256 == 0 {
                    assert!(model.iter().all(|v| set.contains(v)));
                    check_ranges(&mut set, &model, 2 * n);
                }
            }
        }
    }

    fn sorted_set(values: impl IntoIterator<Item = u32>) -> EdgeSet<u32, 1, ByResidue> {
        let mut set = EdgeSet::new();
        for value in values {
            set.push(value);
        }
        set.make_sorted();
        set
    }

    fn sorted_parts(set: &EdgeSet<u32, 1, ByResidue>) -> (usize, Vec<usize>, usize) {
        let Repr::Boxed(boxed) = &set.0 else {
            panic!("not sorted")
        };
        let Boxed::Sorted(sorted) = &**boxed else {
            panic!("not sorted")
        };
        let mut displaced = sorted.displaced.clone();
        displaced.sort_unstable();
        (sorted.sorted_len, displaced, sorted.elements.len())
    }

    /// Values in `ByResidue` order: `16 * i` for `i` in `0..n` (residue 0), so the order is the
    /// numeric order.
    fn multiples(n: u32) -> impl Iterator<Item = u32> {
        (0..n).map(|i| i * RESIDUES)
    }

    #[test]
    fn swap_remove_bookkeeping() {
        // 64 elements: up to 32 unsorted ones are kept.
        let mut set = sorted_set(multiples(64));
        assert_eq!(sorted_parts(&set), (64, vec![], 64));
        // Removing from the prefix with an empty tail: the last prefix element moves in.
        assert!(set.remove(&(16 * 10)));
        assert_eq!(sorted_parts(&set), (63, vec![10], 63));
        // Removing the element at the same displaced slot again: it stays displaced.
        assert!(set.remove(&(16 * 63)));
        assert_eq!(sorted_parts(&set), (62, vec![10], 62));
        assert!(set.contains(&(16 * 62)) && !set.contains(&(16 * 63)));
        // An adjacent displaced position.
        assert!(set.remove(&(16 * 11)));
        assert_eq!(sorted_parts(&set), (61, vec![10, 11], 61));
        // Make the last prefix slot displaced, then remove its element: the slot is gone.
        assert!(set.remove(&(16 * 59)));
        assert_eq!(sorted_parts(&set), (60, vec![10, 11, 59], 60));
        assert!(set.remove(&(16 * 60)));
        assert_eq!(sorted_parts(&set), (59, vec![10, 11], 59));
        // Make the last prefix slot displaced, then move its element into another slot.
        assert!(set.remove(&(16 * 58)));
        assert!(set.remove(&(16 * 56)));
        assert_eq!(sorted_parts(&set), (57, vec![10, 11, 56], 57));
        assert!(set.remove(&(16 * 5)));
        assert_eq!(sorted_parts(&set), (56, vec![5, 10, 11], 56));
        assert!(set.contains(&(16 * 57)));
        set.check_sorted();
        // The tail: inserting appends, removing from the tail swaps within it.
        assert!(set.insert(5) && set.insert(21) && set.insert(37));
        assert_eq!(sorted_parts(&set), (56, vec![5, 10, 11], 59));
        assert!(set.remove(&5));
        assert_eq!(sorted_parts(&set), (56, vec![5, 10, 11], 58));
        assert!(set.contains(&21) && set.contains(&37) && !set.contains(&5));
        // Removing from the prefix with a non-empty tail: a tail element moves into the prefix.
        assert!(set.remove(&(16 * 20)));
        assert_eq!(sorted_parts(&set), (56, vec![5, 10, 11, 20], 57));
        // Removing the last tail element makes the prefix end the array again.
        assert!(set.remove(&37));
        assert_eq!(sorted_parts(&set), (56, vec![5, 10, 11, 20], 56));
        assert!(set.remove(&(16 * 55)));
        assert_eq!(sorted_parts(&set), (55, vec![5, 10, 11, 20], 55));
        set.check_sorted();
        let removed = [5, 10, 11, 20, 55, 56, 58, 59, 60, 63];
        let expected: BTreeSet<u32> = multiples(64)
            .filter(|v| !removed.contains(&(v / 16)))
            .chain([21])
            .collect();
        assert!(expected.iter().all(|v| set.contains(v)));
        // A range query sorts first.
        set.make_sorted();
        assert_eq!(sorted_parts(&set), (set.len(), vec![], set.len()));
        let found: BTreeSet<u32> = set.iter().copied().collect();
        assert_eq!(found, expected);
        assert_eq!(set.len(), expected.len());
    }

    #[test]
    fn whole_prefix_displaced() {
        // Remove from the front of a prefix with an empty tail until every remaining prefix slot
        // is displaced: the binary search finds no intact element and still terminates.
        let mut set = sorted_set(multiples(4));
        assert!(set.remove(&0));
        assert!(set.remove(&16));
        assert_eq!(sorted_parts(&set), (2, vec![0, 1], 2));
        set.check_sorted();
        assert!(set.contains(&32) && set.contains(&48));
        assert!(!set.contains(&0) && !set.contains(&16) && !set.contains(&64));
        assert!(set.remove(&48) && set.remove(&32));
        assert!(set.is_empty() && set.is_sorted());
        assert_eq!(sorted_parts(&set), (0, vec![], 0));
        assert!(set.insert(7) && set.contains(&7));
    }

    /// The unsorted elements (tail plus displaced) of a sorted set.
    fn unsorted_count(set: &EdgeSet<u32, 1, ByResidue>) -> usize {
        let (sorted_len, displaced, len) = sorted_parts(set);
        len - sorted_len + displaced.len()
    }

    #[test]
    fn unsorted_bound_sorts_again() {
        // The bound applies to the length after the change: 6499 elements minus 100 removals
        // keep at most 99 unsorted ones, so the 100th removal of an intact element sorts first.
        let n = 6499;
        let mut set = sorted_set(multiples(n));
        for removed in 0..99 {
            assert!(set.remove(&(16 * (2 * removed))));
            assert_eq!(unsorted_count(&set), removed as usize + 1);
            set.check_sorted();
        }
        assert_eq!((set.len(), unsorted_count(&set)), (6400, 99));
        assert_eq!(max_unsorted(6399), 99);
        assert!(set.remove(&(16 * 198)));
        let (sorted_len, displaced, len) = sorted_parts(&set);
        // Sorted before the removal, which displaced one slot again.
        assert_eq!((sorted_len, displaced.len(), len), (len, 1, 6399));
        set.check_sorted();
        // Every change keeps the unsorted elements within the bound of the resulting length.
        let mut rng = Lcg(7);
        for _ in 0..5000 {
            let value = rng.next(2 * 16 * n);
            if rng.next(2) == 0 {
                set.insert(value);
            } else {
                set.remove(&value);
            }
            assert!(unsorted_count(&set) <= max_unsorted(set.len()));
        }
        set.check_sorted();
    }

    #[test]
    fn removal_that_adds_no_unsorted_element_does_not_sort() {
        // 128 elements: removing the first 32 displaces 32 slots, the bound of the resulting 96
        // elements. Removing an element in a displaced slot keeps 32 unsorted elements (the last
        // prefix element moves into the already displaced slot), so it doesn't sort.
        let mut set = sorted_set(multiples(128));
        for i in 0..32 {
            assert!(set.remove(&(16 * i)));
        }
        assert_eq!((set.len(), unsorted_count(&set)), (96, 32));
        assert_eq!(max_unsorted(95), 32);
        // The first removal moved the last element (16 * 127) into slot 0.
        assert!(set.remove(&(16 * 127)));
        let (sorted_len, displaced, len) = sorted_parts(&set);
        assert_eq!((sorted_len, displaced.len(), len), (95, 32, 95));
        set.check_sorted();
    }

    #[test]
    fn displaced_probe_moves_to_the_nearest_intact_position() {
        // Prefix positions 0..16 with 4..=8 displaced: from the midpoint 8 the nearest intact
        // position is 9, from 5 it is 3 (before it), and 4..9 holds no intact position.
        let mut set = sorted_set(multiples(16));
        let Repr::Boxed(boxed) = &mut set.0 else {
            unreachable!()
        };
        let Boxed::Sorted(sorted) = &mut **boxed else {
            unreachable!()
        };
        for at in 4..=8 {
            sorted.displace(at);
        }
        assert_eq!(sorted.nearest_intact(0, 8, 16), Some(9));
        assert_eq!(sorted.nearest_intact(0, 5, 16), Some(3));
        assert_eq!(sorted.nearest_intact(4, 6, 9), None);
        assert_eq!(sorted.search_intact::<ByResidue>(&(16 * 3)), Some(3));
        assert_eq!(sorted.search_intact::<ByResidue>(&(16 * 12)), Some(12));
        // The displaced values stay where they are, so only the scan finds them.
        assert_eq!(sorted.search_intact::<ByResidue>(&(16 * 6)), None);
        assert_eq!(sorted.position::<ByResidue>(&(16 * 6)), Some(6));
    }

    #[test]
    fn unordered_range_query_returns_none() {
        let set: EdgeSet<u32, 1> = (0..100).collect();
        assert!(set.sorted_range(5, 1).is_none());
    }

    /// Orders like [`ByResidue`], but panics on the comparison that brings [`CMP_BUDGET`] to 0.
    enum Panicking {}

    std::thread_local! {
        static CMP_BUDGET: std::cell::Cell<usize> = const { std::cell::Cell::new(usize::MAX) };
    }

    impl EdgeOrder<u32> for Panicking {
        fn cmp(a: &u32, b: &u32) -> Ordering {
            let budget = CMP_BUDGET.get() - 1;
            CMP_BUDGET.set(budget);
            if budget == 0 {
                panic!("comparison failed");
            }
            ByResidue::cmp(a, b)
        }
    }

    #[test]
    fn panicking_comparison_while_sorting_keeps_a_valid_set() {
        // A sorted set with displaced slots and a tail.
        let build = || {
            let mut set = EdgeSet::<u32, 1, Panicking>::new();
            for value in (0..1000).rev() {
                set.push(value);
            }
            set.make_sorted();
            for value in (0..1000).step_by(3) {
                assert!(set.remove(&value));
            }
            assert!(set.insert(5000));
            set
        };
        // The comparisons of sorting it again.
        let mut set = build();
        CMP_BUDGET.set(usize::MAX);
        set.make_sorted();
        let comparisons = usize::MAX - CMP_BUDGET.get();
        assert!(comparisons > 8, "{comparisons}");
        // Panic at different points of the sort, also after it moved elements.
        for budget in (1..=8).map(|eighths| comparisons * eighths / 8) {
            let mut set = build();
            let expected: BTreeSet<u32> = set.iter().copied().collect();
            CMP_BUDGET.set(budget);
            let result =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| set.make_sorted()));
            CMP_BUDGET.set(usize::MAX);
            assert!(result.is_err(), "budget {budget}");
            set.check_sorted();
            assert_eq!(set.len(), expected.len());
            assert!(
                expected.iter().all(|value| set.contains(value)),
                "budget {budget}"
            );
            set.make_sorted();
            set.check_sorted();
            assert!(set.sorted_range(0, 15 * 1000).is_some());
        }
    }

    #[test]
    fn sorting_lasts_through_changes_and_shrinking() {
        let n = if cfg!(miri) { 300 } else { 10_000 };
        for from_hashed in [false, true] {
            let mut set = EdgeSet::<u32, 1, ByResidue>::new();
            for i in 0..n {
                set.push(i);
            }
            if from_hashed {
                assert!(set.remove(&0));
                assert!(set.is_hashed());
                set.push(0);
            }
            set.make_sorted();
            assert!(set.is_sorted() && !set.is_hashed());
            // A clean sorted set iterates in its order.
            let mut expected: Vec<u32> = (0..n).collect();
            expected.sort_by(ByResidue::cmp);
            assert!(set.iter().copied().eq(expected.iter().copied()));
            // Sorting again does nothing; changes keep it sorted.
            set.make_sorted();
            assert!(set.insert(n) && !set.insert(n));
            set.push(n + 1);
            assert!(set.remove(&5) && !set.remove(&5));
            // Range queries need the unsorted elements sorted first.
            assert!(set.sorted_range(3, 3).is_none());
            set.inflate();
            set.retain(|&v| v != 7);
            assert!(set.is_sorted() && !set.is_hashed());
            set.check_sorted();
            assert!(set.heap_size() > 0 && set.heap_slots() >= set.len());
            assert_eq!(
                set.sorted_range(3, 3 + 16 * 4)
                    .unwrap()
                    .copied()
                    .collect::<Vec<_>>(),
                [3, 19, 35, 51, 67]
            );
            assert_eq!(set.sorted_range(5, 5).unwrap().count(), 0);
            let copy: BTreeSet<u32> = set.iter().copied().collect();
            assert_eq!(set.clone(), set);
            // Shrinking keeps it sorted, exactly sized.
            assert!(set.remove(&9));
            set.shrink_to_fit();
            assert!(set.is_sorted() && !set.is_hashed());
            assert_eq!(set.heap_slots(), set.len());
            assert!(set.sorted_range(3, 3).is_some());
            assert_eq!(
                set.iter().copied().collect::<BTreeSet<u32>>(),
                copy.into_iter().filter(|&v| v != 9).collect()
            );
            set.clear();
            assert!(!set.is_sorted() && set.is_empty() && set.heap_size() == 0);
        }
    }

    #[test]
    fn sorted_owning_iteration_and_encoding() {
        let mut set: EdgeSet<u32, 1, ByResidue> = (0..100).collect();
        set.make_sorted();
        assert!(set.remove(&3) && set.insert(1000));
        let config = bincode::config::standard();
        let encoded = bincode::encode_to_vec(&set, config).unwrap();
        let (decoded, _): (EdgeSet<u32, 1, ByResidue>, _) =
            bincode::decode_from_slice(&encoded, config).unwrap();
        assert!(!decoded.is_sorted() && decoded.len() == 100);
        assert_eq!(decoded, set);
        set.make_sorted();
        let mut iter = set.into_iter();
        assert_eq!(iter.len(), 100);
        assert_eq!(iter.next(), Some(0));
        assert_eq!(iter.next(), Some(16));
    }

    #[test]
    #[should_panic(expected = "never sorted")]
    fn unordered_sets_cant_be_sorted() {
        let mut set: EdgeSet<u32, 1> = (0..1).collect();
        set.make_sorted();
    }

    #[test]
    fn inserts_inflate_and_shrinking_flattens() {
        let mut set = EdgeSet::<u32, 3>::new();
        let n = if cfg!(miri) { 300 } else { 10_000 };
        for i in (0..n).rev() {
            assert!(set.insert(i));
        }
        assert!(set.is_hashed());
        assert!(!set.insert(7));
        set.shrink_to_fit();
        assert!(!set.is_hashed());
        assert_eq!(set.heap_slots(), n as usize);
        // Lookups scan a flat set, without inflating it.
        assert!(set.contains(&7) && !set.contains(&n));
        assert!(!set.is_hashed());
        // Inserting again inflates it.
        assert!(set.insert(n));
        assert!(set.is_hashed());
    }

    #[test]
    fn pushes_append_until_a_removal_inflates() {
        let mut set = EdgeSet::<u32, 3>::new();
        let n = if cfg!(miri) { 300 } else { 10_000 };
        for i in 0..n {
            set.push(i);
        }
        assert!(!set.is_hashed());
        assert!(set.iter().copied().eq(0..n));
        assert!(set.remove(&5) && !set.contains(&5));
        assert!(set.is_hashed());
        set.push(n);
        assert_eq!(set.len(), n as usize);
    }

    #[test]
    fn owning_iteration() {
        for n in [0u32, 3, 20, 100] {
            for inflated in [false, true] {
                let build = || {
                    let mut set: EdgeSet<u32, 3> = (0..n).collect();
                    if inflated {
                        set.inflate();
                    }
                    assert_eq!(set.is_hashed(), inflated && n > 32);
                    set
                };
                let mut iter = build().into_iter();
                assert_eq!(iter.len(), n as usize);
                let mut values: Vec<u32> = iter.by_ref().collect();
                assert_eq!(iter.next(), None);
                values.sort_unstable();
                assert!(values.into_iter().eq(0..n));
                // Dropping a partly consumed iterator frees the rest.
                let mut iter = build().into_iter();
                iter.next();
            }
        }
    }

    #[test]
    fn collect_presizes_and_fits() {
        // The size hint counts every value twice: 200 presizes a hash table, 20 an array. The
        // result is flat and exactly sized either way.
        for n in [100u32, 10, 0] {
            let set: EdgeSet<u32, 3> = (0..n).chain(0..n).collect();
            assert!(!set.is_hashed());
            assert_eq!(set.len(), n as usize);
            if n > 3 {
                assert_eq!(set.heap_slots(), n as usize);
            }
            assert!(sorted(&set).into_iter().eq(0..n));
        }
    }

    #[test]
    fn small_sets_stay_arrays() {
        let mut set: EdgeSet<u32, 4> = (0..20).collect();
        set.inflate();
        assert!(set.remove(&19) && !set.is_hashed());
        set.retain(|&v| v < 3);
        set.shrink_to_fit();
        assert!(!(set.heap_capacity() > 0));
        assert_eq!(set.heap_size(), 0);
    }

    #[test]
    fn same_size_as_an_auto_set() {
        assert_eq!(size_of::<EdgeSet<u32, 6>>(), 32);
        assert_eq!(size_of::<EdgeSet<u32, 4>>(), 24);
        assert_eq!(size_of::<EdgeSet<u64, 3>>(), 32);
        assert_eq!(size_of::<EdgeSet<u32, 0>>(), 16);
    }

    #[test]
    fn encodes_like_an_auto_set() {
        let config = bincode::config::standard();
        let set: EdgeSet<u32, 2> = [5, 3, 9, 1, 7].into_iter().collect();
        let encoded = bincode::encode_to_vec(&set, config).unwrap();
        let auto: crate::AutoSet<u32> = [5, 3, 9, 1, 7].into_iter().collect();
        let (decoded_auto, _): (crate::AutoSet<u32>, _) =
            bincode::decode_from_slice(&encoded, config).unwrap();
        assert_eq!(decoded_auto, auto);
        let from_auto = bincode::encode_to_vec(&auto, config).unwrap();
        let (decoded, _): (EdgeSet<u32, 2>, _) =
            bincode::decode_from_slice(&from_auto, config).unwrap();
        assert_eq!(decoded.len(), 5);
        assert!([5, 3, 9, 1, 7].iter().all(|v| decoded.contains(v)));
    }
}
