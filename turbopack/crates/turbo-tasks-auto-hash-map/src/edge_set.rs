//! A set for a task's dependency edges: a flat array of exactly its elements, inflated to a hash
//! table while it is being changed.
//!
//! A flat set stores exactly its elements: no empty buckets, control bytes or power-of-two rounding
//! as in a hash table. Lookups scan it.
//!
//! * Inflating is implicit: [`EdgeSet::insert`] and [`EdgeSet::remove`] switch an array of more
//!   than 32 elements to a hash table first, as more changes usually follow. [`EdgeSet::contains`]
//!   never changes the representation.
//! * Flattening is explicit: [`EdgeSet::shrink_to_fit`] turns a hash table (or an ordered tree)
//!   back into an exactly sized array. The callers know when a batch of changes is done, e.g. when
//!   the owning task completes.
//! * [`EdgeSet::push`] adds an element the caller guarantees is new, without looking it up or
//!   inflating. A task's reverse edges are only added when the forward edge is new, so they are
//!   pushed.
//! * A set with an [`EdgeOrder`] can be switched to an ordered tree with [`EdgeSet::make_ordered`],
//!   for range queries ([`EdgeSet::ordered_range`]). Only that call switches to it. The set then
//!   stays ordered through inserts, pushes and removals, until it is flattened.
//!
//! # Representation
//! * A [`TinyVec`] with a `u32` length: up to `INLINE` elements inline, then a heap array.
//! * Or, while inflated or ordered, a boxed hash table or B-tree. The `TinyVec`'s non-zero length
//!   leaves room for the enum's discriminant, so this costs no space.
//!
//! The encoded form (the length, then the elements) is the same as an [`AutoSet`]'s.
//!
//! [`AutoSet`]: crate::AutoSet

use std::{
    cmp::Ordering,
    collections::{BTreeSet, btree_set},
    fmt::{self, Debug},
    hash::{BuildHasherDefault, Hash},
    iter::FusedIterator,
    marker::PhantomData,
    slice,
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

/// The ordered form.
type Tree<T, O> = BTreeSet<Ordered<T, O>>;

/// The largest number of elements a set can hold.
const MAX_LEN: usize = u32::MAX as usize - 1;
/// An array of at most this many elements is scanned rather than inflated.
const MAX_SCANNED_LEN: usize = 32;

/// The flat form.
type Array<T, const INLINE: usize> = TinyVec<T, INLINE, MAX_LEN, u32>;

/// The order of an [`EdgeSet`]'s elements while it is ordered, see [`EdgeSet::make_ordered`].
///
/// Implemented by a marker type, so a set's order can differ from its elements' [`Ord`] (or the
/// elements don't need to implement [`Ord`] at all). It must be a total order consistent with the
/// elements' [`Eq`].
pub trait EdgeOrder<T> {
    /// Whether this is an order at all: `false` only for [`Unordered`].
    const ORDERED: bool = true;

    fn cmp(a: &T, b: &T) -> Ordering;
}

/// The default [`EdgeOrder`] of an [`EdgeSet`]: none. Such a set is never ordered:
/// [`EdgeSet::make_ordered`] panics.
pub enum Unordered {}

impl<T> EdgeOrder<T> for Unordered {
    const ORDERED: bool = false;

    fn cmp(_: &T, _: &T) -> Ordering {
        unreachable!("an `EdgeSet` without an `EdgeOrder` is never ordered")
    }
}

/// An element of an ordered set, compared by the set's [`EdgeOrder`].
#[repr(transparent)]
struct Ordered<T, O>(T, PhantomData<fn() -> O>);

impl<T, O> Ordered<T, O> {
    fn new(value: T) -> Self {
        Self(value, PhantomData)
    }
}

impl<T, O: EdgeOrder<T>> PartialEq for Ordered<T, O> {
    fn eq(&self, other: &Self) -> bool {
        O::cmp(&self.0, &other.0) == Ordering::Equal
    }
}

impl<T, O: EdgeOrder<T>> Eq for Ordered<T, O> {}

impl<T, O: EdgeOrder<T>> PartialOrd for Ordered<T, O> {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl<T, O: EdgeOrder<T>> Ord for Ordered<T, O> {
    fn cmp(&self, other: &Self) -> Ordering {
        O::cmp(&self.0, &other.0)
    }
}

/// A set of `Copy` values for a task's dependency edges, see the module docs. `O` is the order of
/// the set while it is ordered, see [`EdgeSet::make_ordered`].
pub struct EdgeSet<T, const INLINE: usize = 0, O = Unordered>(Repr<T, INLINE, O>);

enum Repr<T, const INLINE: usize, O> {
    Flat(Array<T, INLINE>),
    /// Behind one box for both, so the enum fits in the `TinyVec`'s single niche.
    Boxed(Box<Boxed<T, O>>),
}

enum Boxed<T, O> {
    Hashed(Table<T>),
    Ordered(Tree<T, O>),
}

impl<T, const INLINE: usize, O> Default for EdgeSet<T, INLINE, O> {
    fn default() -> Self {
        Self::new()
    }
}

/// An iterator over an [`EdgeSet`]'s elements, in no particular order (in the set's order while
/// it is ordered).
pub enum Iter<'a, T, O = Unordered> {
    Slice(slice::Iter<'a, T>),
    Table(hashbrown::hash_map::Keys<'a, T, ()>),
    #[doc(hidden)]
    Tree(TreeIter<'a, T, O>),
}

/// An iterator over an ordered [`EdgeSet`]'s elements.
#[doc(hidden)]
pub struct TreeIter<'a, T, O>(btree_set::Iter<'a, Ordered<T, O>>);

impl<'a, T, O> Iterator for Iter<'a, T, O> {
    type Item = &'a T;

    #[inline]
    fn next(&mut self) -> Option<&'a T> {
        match self {
            Iter::Slice(iter) => iter.next(),
            Iter::Table(iter) => iter.next(),
            Iter::Tree(iter) => iter.0.next().map(|value| &value.0),
        }
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        match self {
            Iter::Slice(iter) => iter.size_hint(),
            Iter::Table(iter) => iter.size_hint(),
            Iter::Tree(iter) => iter.0.size_hint(),
        }
    }
}

impl<T, O> ExactSizeIterator for Iter<'_, T, O> {}

// All inner iterators are fused.
impl<T, O> FusedIterator for Iter<'_, T, O> {}

impl<T, O> Clone for Iter<'_, T, O> {
    fn clone(&self) -> Self {
        match self {
            Iter::Slice(iter) => Iter::Slice(iter.clone()),
            Iter::Table(iter) => Iter::Table(iter.clone()),
            Iter::Tree(iter) => Iter::Tree(TreeIter(iter.0.clone())),
        }
    }
}

impl<T, const INLINE: usize, O> EdgeSet<T, INLINE, O> {
    pub const fn new() -> Self {
        Self(Repr::Flat(TinyVec::new()))
    }

    /// An empty flat set with room for `capacity` elements. Building a set of known distinct
    /// elements with [`EdgeSet::push`] from it gives an exactly sized array, like decoding does.
    pub fn with_capacity(capacity: usize) -> Self {
        Self(Repr::Flat(Array::with_capacity(capacity)))
    }

    #[inline]
    fn is_hashed(&self) -> bool {
        matches!(&self.0, Repr::Boxed(boxed) if matches!(**boxed, Boxed::Hashed(_)))
    }

    /// Whether the elements are in a hash table, i.e. the set is inflated.
    pub fn is_hash_table(&self) -> bool {
        self.is_hashed()
    }

    /// Whether the elements are in an ordered tree, see [`EdgeSet::make_ordered`].
    pub fn is_ordered(&self) -> bool {
        matches!(&self.0, Repr::Boxed(boxed) if matches!(**boxed, Boxed::Ordered(_)))
    }

    #[inline]
    pub fn len(&self) -> usize {
        match &self.0 {
            Repr::Flat(array) => array.len(),
            Repr::Boxed(boxed) => match &**boxed {
                Boxed::Hashed(table) => table.len(),
                Boxed::Ordered(tree) => tree.len(),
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

    pub fn iter(&self) -> Iter<'_, T, O> {
        match &self.0 {
            Repr::Flat(array) => Iter::Slice(array.iter()),
            Repr::Boxed(boxed) => match &**boxed {
                Boxed::Hashed(table) => Iter::Table(table.keys()),
                Boxed::Ordered(tree) => Iter::Tree(TreeIter(tree.iter())),
            },
        }
    }

    pub fn clear(&mut self) {
        *self = Self::new();
    }
}

/// Elements per node of the standard library's B-tree (`2 * B - 1` with `B = 6`).
const TREE_NODE_CAPACITY: usize = 11;

/// An estimate of the nodes of a B-tree of `len` elements: full leaves, as when it is built from
/// a sorted sequence, and one internal node per [`TREE_NODE_CAPACITY`] + 1 children. Insertions
/// split nodes, so a tree that grew by insertions has up to about twice as many.
fn tree_nodes(len: usize) -> (usize, usize) {
    let leaves = len.div_ceil(TREE_NODE_CAPACITY);
    let mut internal = 0;
    let mut level = leaves;
    while level > 1 {
        level = level.div_ceil(TREE_NODE_CAPACITY + 1);
        internal += level;
    }
    (leaves, internal)
}

impl<T: Copy + Eq + Hash, const INLINE: usize, O: EdgeOrder<T>> EdgeSet<T, INLINE, O> {
    /// Bytes this set owns on the heap. Excludes heap memory owned by the elements. An estimate
    /// for an ordered set, whose tree doesn't report its allocations: full leaves plus their
    /// internal nodes, as when the tree is built from a sorted sequence.
    pub fn heap_size(&self) -> usize {
        match &self.0 {
            Repr::Flat(_) => self.heap_capacity() * size_of::<T>(),
            Repr::Boxed(boxed) => {
                size_of::<Boxed<T, O>>()
                    + match &**boxed {
                        Boxed::Hashed(table) => table.allocation_size(),
                        Boxed::Ordered(tree) => {
                            // A leaf holds the elements, a parent pointer and two `u16`s; an
                            // internal node also holds its child pointers.
                            let leaf = TREE_NODE_CAPACITY * size_of::<T>()
                                + size_of::<usize>()
                                + 2 * size_of::<u16>();
                            let internal = leaf + (TREE_NODE_CAPACITY + 1) * size_of::<usize>();
                            let (leaves, internals) = tree_nodes(tree.len());
                            leaves * leaf + internals * internal
                        }
                    }
            }
        }
    }

    /// Entry slots in the heap allocation: the array's capacity, the hash table's buckets, or an
    /// estimate of the ordered tree's element slots (see [`Self::heap_size`]).
    pub fn heap_slots(&self) -> usize {
        match &self.0 {
            Repr::Flat(_) => self.heap_capacity(),
            Repr::Boxed(boxed) => match &**boxed {
                Boxed::Hashed(table) => match table.capacity() {
                    0 => 0,
                    capacity if capacity < 8 => capacity + 1,
                    capacity => capacity / 7 * 8,
                },
                Boxed::Ordered(tree) => {
                    let (leaves, internals) = tree_nodes(tree.len());
                    (leaves + internals) * TREE_NODE_CAPACITY
                }
            },
        }
    }

    /// Whether `value` is in the set: a hash or tree lookup while inflated or ordered, a scan
    /// otherwise.
    pub fn contains(&self, value: &T) -> bool {
        match &self.0 {
            Repr::Flat(array) => array.contains(value),
            Repr::Boxed(boxed) => match &**boxed {
                Boxed::Hashed(table) => table.contains_key(value),
                Boxed::Ordered(tree) => tree.contains(&Ordered::new(*value)),
            },
        }
    }

    /// Switches a large array to a hash table, ahead of a run of lookups. Small arrays stay
    /// arrays: scanning them is about as fast. An ordered set stays ordered. [`Self::insert`] and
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

    /// Switches the set to a tree ordered by `O`, for [`Self::ordered_range`]. It stays ordered
    /// through inserts, pushes and removals, until [`Self::shrink_to_fit`] flattens it (or it is
    /// cleared). The previous array or hash table is freed before this returns. Does nothing if
    /// the set is already ordered.
    ///
    /// # Panics
    ///
    /// If `O` is [`Unordered`].
    pub fn make_ordered(&mut self) {
        assert!(
            O::ORDERED,
            "an `EdgeSet` without an `EdgeOrder` is never ordered"
        );
        let tree: Tree<T, O> = match &self.0 {
            Repr::Flat(array) => array.iter().map(|&value| Ordered::new(value)).collect(),
            Repr::Boxed(boxed) => match &**boxed {
                Boxed::Hashed(table) => table.keys().map(|&value| Ordered::new(value)).collect(),
                Boxed::Ordered(_) => return,
            },
        };
        self.0 = Repr::Boxed(Box::new(Boxed::Ordered(tree)));
    }

    /// The elements from `from` to `to` (both inclusive) in the set's order, or `None` if the set
    /// isn't ordered (see [`Self::make_ordered`]).
    ///
    /// # Panics
    ///
    /// If `from` is after `to`.
    pub fn ordered_range(&self, from: T, to: T) -> Option<impl Iterator<Item = &T> + '_> {
        let Repr::Boxed(boxed) = &self.0 else {
            return None;
        };
        let Boxed::Ordered(tree) = &**boxed else {
            return None;
        };
        Some(
            tree.range(Ordered::new(from)..=Ordered::new(to))
                .map(|value| &value.0),
        )
    }

    /// Adds `value`, returning whether it was not in the set yet. Looks it up first, inflating a
    /// large array.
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
                Boxed::Ordered(tree) => tree.insert(Ordered::new(value)),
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
            Repr::Boxed(boxed) => {
                let new = match &mut **boxed {
                    Boxed::Hashed(table) => table.insert(value, ()).is_none(),
                    Boxed::Ordered(tree) => tree.insert(Ordered::new(value)),
                };
                debug_assert!(new, "EdgeSet::push of a value that is already in the set");
            }
        }
    }

    /// Removes `value`, returning whether it was in the set. Inflates a large array first.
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
                Boxed::Ordered(tree) => tree.remove(&Ordered::new(*value)),
            },
        }
    }

    /// Adds each value, like [`Self::insert`].
    pub fn extend(&mut self, iter: impl IntoIterator<Item = T>) {
        for value in iter {
            self.insert(value);
        }
    }

    /// Keeps only the elements for which `keep` returns true.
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
                Boxed::Ordered(tree) => tree.retain(|value| keep(&value.0)),
            },
        }
    }

    /// Flattens a hash table or an ordered tree into an exactly sized array, and drops an array's
    /// spare capacity, moving the elements inline if they fit.
    pub fn shrink_to_fit(&mut self) {
        match &mut self.0 {
            Repr::Flat(array) => array.shrink_to_fit(),
            Repr::Boxed(_) => {
                let mut array = Array::with_capacity(self.len());
                array.extend(self.iter().copied());
                self.0 = Repr::Flat(array);
            }
        }
    }
}

impl<T: Copy + Eq + Hash, const INLINE: usize, O: EdgeOrder<T>> Clone for EdgeSet<T, INLINE, O> {
    /// A flat, exactly sized copy.
    fn clone(&self) -> Self {
        let mut array = Array::with_capacity(self.len());
        array.extend(self.iter().copied());
        Self(Repr::Flat(array))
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
        let mut set = Self(if lower > MAX_SCANNED_LEN {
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
    type IntoIter = Iter<'a, T, O>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

impl<T: Copy, const INLINE: usize, O> IntoIterator for EdgeSet<T, INLINE, O> {
    type Item = T;
    type IntoIter = IntoIter<T, INLINE, O>;

    fn into_iter(self) -> Self::IntoIter {
        IntoIter(match self.0 {
            Repr::Flat(array) => IntoIterInner::Array(array.into_iter()),
            Repr::Boxed(boxed) => match *boxed {
                Boxed::Hashed(table) => IntoIterInner::Table(table.into_keys()),
                Boxed::Ordered(tree) => IntoIterInner::Tree(tree.into_iter()),
            },
        })
    }
}

/// An owning iterator over an [`EdgeSet`]'s elements, in no particular order (in the set's order
/// while it is ordered).
pub struct IntoIter<T, const INLINE: usize, O = Unordered>(IntoIterInner<T, INLINE, O>);

enum IntoIterInner<T, const INLINE: usize, O> {
    Array(tiny_vec::IntoIter<T, INLINE, MAX_LEN, u32>),
    Table(hashbrown::hash_map::IntoKeys<T, ()>),
    Tree(btree_set::IntoIter<Ordered<T, O>>),
}

impl<T: Copy, const INLINE: usize, O> Iterator for IntoIter<T, INLINE, O> {
    type Item = T;

    #[inline]
    fn next(&mut self) -> Option<T> {
        match &mut self.0 {
            IntoIterInner::Array(iter) => iter.next(),
            IntoIterInner::Table(keys) => keys.next(),
            IntoIterInner::Tree(iter) => iter.next().map(|value| value.0),
        }
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        match &self.0 {
            IntoIterInner::Array(iter) => iter.size_hint(),
            IntoIterInner::Table(keys) => keys.size_hint(),
            IntoIterInner::Tree(iter) => iter.size_hint(),
        }
    }
}

impl<T: Copy, const INLINE: usize, O> ExactSizeIterator for IntoIter<T, INLINE, O> {}

// All inner iterators are fused.
impl<T: Copy, const INLINE: usize, O> FusedIterator for IntoIter<T, INLINE, O> {}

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
        Ok(Self(Repr::Flat(array)))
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

    /// The model's values with residue `residue`, via `ordered_range` on an ordered set.
    fn check_ranges<const INLINE: usize>(
        set: &EdgeSet<u32, INLINE, ByResidue>,
        model: &BTreeSet<u32>,
        range: u32,
    ) {
        for residue in 0..RESIDUES {
            let last = (range.saturating_sub(1) / RESIDUES) * RESIDUES + residue;
            let found: Vec<u32> = set
                .ordered_range(residue, last.max(residue))
                .expect("the set is ordered")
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

    fn random_ops<const INLINE: usize>(seed: u64, ops: usize, range: u32) {
        random_ops_with::<INLINE, Unordered>(seed, ops, range, |_, _| {});
    }

    /// Random operations checked against a `BTreeSet`. With an order, operation 9 sometimes
    /// switches the set to its ordered form, which must last until it is flattened or cleared,
    /// and `check_ordered` checks it after each operation.
    fn random_ops_with<const INLINE: usize, O: EdgeOrder<u32>>(
        seed: u64,
        ops: usize,
        range: u32,
        check_ordered: impl Fn(&EdgeSet<u32, INLINE, O>, &BTreeSet<u32>),
    ) {
        let ordered_order = O::ORDERED;
        let mut rng = Lcg(seed);
        let mut set = EdgeSet::<u32, INLINE, O>::new();
        let mut model = BTreeSet::new();
        let mut ordered = false;
        for _ in 0..ops {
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
                8 => {
                    set.retain(|v| v % 7 != value % 7);
                    model.retain(|v| v % 7 != value % 7);
                }
                9 if ordered_order && rng.next(2) == 0 => {
                    set.make_ordered();
                    ordered = true;
                }
                9 => set.inflate(),
                10 if rng.next(16) == 0 => {
                    set.clear();
                    model.clear();
                    ordered = false;
                }
                _ => {
                    if rng.next(4) == 0 {
                        set.shrink_to_fit();
                        ordered = false;
                    }
                }
            }
            assert_eq!(set.is_ordered(), ordered);
            assert!(!(ordered && set.is_hashed()));
            if ordered {
                check_ordered(&set, &model);
            } else {
                assert_eq!(set.ordered_range(value, value).map(|r| r.count()), None);
            }
            assert_eq!(set.contains(&value), model.contains(&value));
            assert_eq!(set.len(), model.len());
            assert!(sorted(&set).iter().eq(model.iter()));
        }
        assert_eq!(set.clone(), set);
        assert!(!set.clone().is_ordered());
        let mut owned: Vec<_> = set.clone().into_iter().collect();
        owned.sort_unstable();
        assert!(owned.iter().eq(model.iter()));
        set.shrink_to_fit();
        assert!(!set.is_hashed());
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
            random_ops::<0>(seed, ops, 300);
            random_ops::<3>(seed, ops, 40);
            random_ops::<4>(seed, ops, 2000);
            random_ops::<6>(seed, ops, 2000);
        }
    }

    #[test]
    fn ordered_matches_a_btree_set() {
        let ops = if cfg!(miri) { 400 } else { 20_000 };
        for seed in 0..4 {
            random_ops_with::<0, ByResidue>(seed, ops, 300, |set, model| {
                check_ranges(set, model, 300)
            });
            random_ops_with::<1, ByResidue>(seed, ops, 2000, |set, model| {
                // All ranges after every operation would be slow: check a few.
                if model.len() % 8 == 0 {
                    check_ranges(set, model, 2000)
                }
            });
        }
    }

    #[test]
    fn ordering_lasts_until_flattened() {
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
            set.make_ordered();
            assert!(set.is_ordered() && !set.is_hashed());
            // Iteration follows the order.
            let mut expected: Vec<u32> = (0..n).collect();
            expected.sort_by(ByResidue::cmp);
            assert!(set.iter().copied().eq(expected.iter().copied()));
            // Ordering again does nothing; changes keep it ordered.
            set.make_ordered();
            assert!(set.insert(n) && !set.insert(n));
            set.push(n + 1);
            assert!(set.remove(&5) && !set.remove(&5));
            set.inflate();
            set.retain(|&v| v != 7);
            assert!(set.is_ordered());
            assert!(set.heap_size() > 0 && set.heap_slots() >= set.len());
            assert_eq!(
                set.ordered_range(3, 3 + 16 * 4)
                    .unwrap()
                    .copied()
                    .collect::<Vec<_>>(),
                [3, 19, 35, 51, 67]
            );
            assert_eq!(set.ordered_range(5, 5).unwrap().count(), 0);
            let ordered_copy: BTreeSet<u32> = set.iter().copied().collect();
            assert_eq!(set.clone(), set);
            // Flattening gives an exactly sized array of the same elements.
            set.shrink_to_fit();
            assert!(!set.is_ordered() && !set.is_hashed());
            assert_eq!(set.heap_slots(), set.len());
            assert_eq!(set.iter().copied().collect::<BTreeSet<u32>>(), ordered_copy);
            set.make_ordered();
            set.clear();
            assert!(!set.is_ordered() && set.is_empty() && set.heap_size() == 0);
        }
    }

    #[test]
    fn ordered_owning_iteration_and_encoding() {
        let mut set: EdgeSet<u32, 1, ByResidue> = (0..100).collect();
        set.make_ordered();
        let config = bincode::config::standard();
        let encoded = bincode::encode_to_vec(&set, config).unwrap();
        let (decoded, _): (EdgeSet<u32, 1, ByResidue>, _) =
            bincode::decode_from_slice(&encoded, config).unwrap();
        assert!(!decoded.is_ordered() && decoded.len() == 100);
        assert_eq!(decoded, set);
        let mut iter = set.into_iter();
        assert_eq!(iter.len(), 100);
        assert_eq!(iter.next(), Some(0));
        assert_eq!(iter.next(), Some(16));
    }

    #[test]
    #[should_panic(expected = "never ordered")]
    fn unordered_sets_cant_be_ordered() {
        let mut set: EdgeSet<u32, 1> = (0..1).collect();
        set.make_ordered();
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
