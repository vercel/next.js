//! A set for a task's dependency edges that is either a flat array or double hashed: a hash map
//! from a group key to the group's members, for looking up all elements of one group.
//!
//! It works like an [`EdgeSet`], but where an [`EdgeSet`] switches to a hash table, this set
//! switches to the double hashed form:
//!
//! * [`GroupedEdgeSet::insert`], [`GroupedEdgeSet::remove`] and [`GroupedEdgeSet::inflate`] switch
//!   an array of more than 32 elements to the double hashed form first. Smaller arrays are scanned.
//!   [`GroupedEdgeSet::make_grouped`] switches any array.
//! * [`GroupedEdgeSet::push`] adds an element the caller guarantees is new, without looking it up
//!   or switching an array.
//! * [`GroupedEdgeSet::shrink_to_fit`] flattens the set into an exactly sized array again.
//!
//! The elements are split into a group key and a member by an [`EdgeGroup`]. The double hashed
//! form stores groups with a single member in one map (key to member) and larger groups in another
//! (key to a set of members), so a group with one member costs one map entry and no allocation.
//! It stores only the members per group, so it can't hand out references to elements: unlike
//! [`EdgeSet::iter`], [`GroupedEdgeSet::iter`] yields elements by value.
//!
//! The encoded form is the same as an [`EdgeSet`]'s, and decoding gives a flat set.

use std::{
    fmt::{self, Debug},
    hash::{BuildHasherDefault, Hash},
    iter::FusedIterator,
};

use bincode::{
    Decode, Encode,
    de::Decoder,
    enc::Encoder,
    error::{DecodeError, EncodeError},
    impl_borrow_decode,
};
use hashbrown::{HashMap, hash_map::Entry};
use rustc_hash::FxHasher;
use shrink_to_fit::ShrinkToFit;

#[cfg(doc)]
use crate::EdgeSet;
use crate::{
    AutoSet, BackingMapStorage,
    edge_set::{Array, MAX_LEN, MAX_SCANNED_LEN},
    tiny_vec,
};

/// How a [`GroupedEdgeSet`] splits its elements into a group key and a member. Implemented by a
/// marker type. `join(split(value))` must give `value` back.
pub trait EdgeGroup<T> {
    type Key: Copy + Eq + Hash;
    type Member: Copy + Eq + Hash;

    fn split(value: &T) -> (Self::Key, Self::Member);
    fn join(key: Self::Key, member: Self::Member) -> T;
}

type BuildHasher = BuildHasherDefault<FxHasher>;

/// The members of a group with more than one member.
type Members<M> = AutoSet<M, BuildHasher, 0>;

/// The double hashed form.
///
/// A group key is in at most one of the maps, and a group in `multi` is never empty. A group in
/// `multi` normally has at least two members: a removal that leaves one member moves it to
/// `singles`. Only a [`GroupedEdgeSet::retain`] whose predicate panicked can leave groups with a
/// single member in `multi`, which every operation handles; the next successful `retain` moves them
/// to `singles`.
struct Groups<K, M> {
    /// The groups with a single member.
    singles: HashMap<K, M, BuildHasher>,
    /// The groups with more members.
    multi: HashMap<K, Members<M>, BuildHasher>,
    /// The number of elements.
    len: usize,
}

impl<K: Copy + Eq + Hash, M: Copy + Eq + Hash> Groups<K, M> {
    fn new() -> Self {
        Self {
            singles: HashMap::default(),
            multi: HashMap::default(),
            len: 0,
        }
    }

    fn contains(&self, key: &K, member: &M) -> bool {
        match self.singles.get(key) {
            Some(only) => only == member,
            None => self
                .multi
                .get(key)
                .is_some_and(|members| members.contains(member)),
        }
    }

    fn insert(&mut self, key: K, member: M) -> bool {
        let new = match self.multi.entry(key) {
            Entry::Occupied(mut members) => members.get_mut().insert(member),
            Entry::Vacant(multi_entry) => match self.singles.entry(key) {
                Entry::Occupied(entry) => {
                    if *entry.get() == member {
                        false
                    } else {
                        // The second member: the group moves from `singles` to `multi`.
                        let only = entry.remove();
                        let mut members = Members::with_capacity(2);
                        members.insert(only);
                        members.insert(member);
                        multi_entry.insert(members);
                        true
                    }
                }
                Entry::Vacant(entry) => {
                    entry.insert(member);
                    true
                }
            },
        };
        self.len += new as usize;
        new
    }

    fn remove(&mut self, key: &K, member: &M) -> bool {
        match self.singles.entry(*key) {
            Entry::Occupied(entry) => {
                if entry.get() != member {
                    return false;
                }
                entry.remove();
            }
            Entry::Vacant(_) => {
                let Entry::Occupied(mut entry) = self.multi.entry(*key) else {
                    return false;
                };
                let members = entry.get_mut();
                if !members.remove(member) {
                    return false;
                }
                match members.len() {
                    0 => {
                        entry.remove();
                    }
                    1 => {
                        // One member is left: the group moves from `multi` to `singles`.
                        let only = *members.iter().next().expect("one member is left");
                        entry.remove();
                        self.singles.insert(*key, only);
                    }
                    _ => {}
                }
            }
        }
        self.len -= 1;
        true
    }

    /// Moves the groups in `multi` with a single member to `singles`. Calls no user code besides
    /// hashing.
    fn demote_singles(&mut self) {
        let singles = &mut self.singles;
        self.multi.retain(|&key, members| {
            if members.len() != 1 {
                return true;
            }
            let only = *members.iter().next().expect("one member is left");
            singles.insert(key, only);
            false
        });
    }

    fn shrink_to_fit(&mut self) {
        self.singles.shrink_to_fit();
        self.multi.shrink_to_fit();
    }
}

/// A set of `Copy` values for a task's dependency edges, see the module docs.
pub struct GroupedEdgeSet<T, G: EdgeGroup<T>, const INLINE: usize = 0>(Repr<T, G, INLINE>);

enum Repr<T, G: EdgeGroup<T>, const INLINE: usize> {
    Flat(Array<T, INLINE>),
    DoubleHashed(Box<Groups<G::Key, G::Member>>),
}

impl<T, G: EdgeGroup<T>, const INLINE: usize> Default for GroupedEdgeSet<T, G, INLINE> {
    fn default() -> Self {
        Self::new()
    }
}

/// An iterator over a [`GroupedEdgeSet`]'s elements, by value, in no particular order.
pub struct Iter<'a, T, G: EdgeGroup<T>>(IterInner<'a, T, G>);

enum IterInner<'a, T, G: EdgeGroup<T>> {
    Flat(std::slice::Iter<'a, T>),
    DoubleHashed {
        singles: hashbrown::hash_map::Iter<'a, G::Key, G::Member>,
        multi: hashbrown::hash_map::Iter<'a, G::Key, Members<G::Member>>,
        current: Option<CurrentGroup<'a, G::Key, G::Member>>,
        remaining: usize,
    },
}

/// The iterator of the backing map of a group's members.
type MembersIter<'a, M> = <HashMap<M, (), BuildHasher> as BackingMapStorage<M, ()>>::Iter<'a>;

/// The group in `multi` an [`Iter`] is in, and the iterator of its remaining members.
type CurrentGroup<'a, K, M> = (K, crate::set::Iter<MembersIter<'a, M>>);

impl<T: Copy, G: EdgeGroup<T>> Iterator for Iter<'_, T, G> {
    type Item = T;

    fn next(&mut self) -> Option<T> {
        match &mut self.0 {
            IterInner::Flat(iter) => iter.next().copied(),
            IterInner::DoubleHashed {
                singles,
                multi,
                current,
                remaining,
            } => {
                if let Some((&key, &member)) = singles.next() {
                    *remaining -= 1;
                    return Some(G::join(key, member));
                }
                loop {
                    if let Some((key, members)) = current
                        && let Some(&member) = members.next()
                    {
                        *remaining -= 1;
                        return Some(G::join(*key, member));
                    }
                    let (&key, members) = multi.next()?;
                    *current = Some((key, members.iter()));
                }
            }
        }
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        match &self.0 {
            IterInner::Flat(iter) => iter.size_hint(),
            IterInner::DoubleHashed { remaining, .. } => (*remaining, Some(*remaining)),
        }
    }
}

impl<T: Copy, G: EdgeGroup<T>> ExactSizeIterator for Iter<'_, T, G> {}

impl<T: Copy, G: EdgeGroup<T>> FusedIterator for Iter<'_, T, G> {}

impl<T, G: EdgeGroup<T>, const INLINE: usize> GroupedEdgeSet<T, G, INLINE> {
    pub const fn new() -> Self {
        Self(Repr::Flat(Array::new()))
    }

    /// An empty flat set with room for `capacity` elements, see [`EdgeSet::with_capacity`].
    pub fn with_capacity(capacity: usize) -> Self {
        Self(Repr::Flat(Array::with_capacity(capacity)))
    }

    /// Whether the set is double hashed (and [`Self::group`] works), rather than a flat array.
    pub fn is_grouped(&self) -> bool {
        matches!(self.0, Repr::DoubleHashed(_))
    }

    #[inline]
    pub fn len(&self) -> usize {
        match &self.0 {
            Repr::Flat(array) => array.len(),
            Repr::DoubleHashed(groups) => groups.len,
        }
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn clear(&mut self) {
        *self = Self::new();
    }
}

impl<T: Copy + Eq + Hash, G: EdgeGroup<T>, const INLINE: usize> GroupedEdgeSet<T, G, INLINE> {
    /// The elements, by value.
    pub fn iter(&self) -> Iter<'_, T, G> {
        Iter(match &self.0 {
            Repr::Flat(array) => IterInner::Flat(array.iter()),
            Repr::DoubleHashed(groups) => IterInner::DoubleHashed {
                singles: groups.singles.iter(),
                multi: groups.multi.iter(),
                current: None,
                remaining: groups.len,
            },
        })
    }

    /// Bytes this set owns on the heap. Excludes heap memory owned by the elements.
    pub fn heap_size(&self) -> usize {
        match &self.0 {
            Repr::Flat(array) if array.capacity() > INLINE => array.capacity() * size_of::<T>(),
            Repr::Flat(_) => 0,
            Repr::DoubleHashed(groups) => {
                size_of::<Groups<G::Key, G::Member>>()
                    + groups.singles.allocation_size()
                    + groups.multi.allocation_size()
                    + groups
                        .multi
                        .values()
                        .map(|members| members.allocation_size())
                        .sum::<usize>()
            }
        }
    }

    /// Whether `value` is in the set: hash lookups when double hashed, a scan otherwise.
    pub fn contains(&self, value: &T) -> bool {
        match &self.0 {
            Repr::Flat(array) => array.contains(value),
            Repr::DoubleHashed(groups) => {
                let (key, member) = G::split(value);
                groups.contains(&key, &member)
            }
        }
    }

    /// Switches an array of more than 32 elements to the double hashed form, ahead of a run of
    /// lookups, like [`EdgeSet::inflate`]. Smaller arrays stay arrays: scanning them is about as
    /// fast. [`Self::insert`] and [`Self::remove`] do this themselves.
    pub fn inflate(&mut self) {
        if let Repr::Flat(array) = &self.0
            && array.len() > MAX_SCANNED_LEN
        {
            self.make_grouped();
        }
    }

    /// Switches the set to the double hashed form, for [`Self::group`], whatever its size. It
    /// stays double hashed until [`Self::shrink_to_fit`] flattens it (or it is cleared). The array
    /// is freed before this returns. Does nothing if the set is already double hashed.
    pub fn make_grouped(&mut self) {
        let Repr::Flat(array) = &self.0 else {
            return;
        };
        let mut groups = Groups::new();
        for value in array.iter() {
            let (key, member) = G::split(value);
            groups.insert(key, member);
        }
        groups.shrink_to_fit();
        self.0 = Repr::DoubleHashed(Box::new(groups));
    }

    /// The members of group `key`, or `None` if the set isn't double hashed (see
    /// [`Self::make_grouped`]).
    pub fn group(&self, key: &G::Key) -> Option<impl Iterator<Item = G::Member> + '_> {
        let Repr::DoubleHashed(groups) = &self.0 else {
            return None;
        };
        Some(
            groups.singles.get(key).copied().into_iter().chain(
                groups
                    .multi
                    .get(key)
                    .into_iter()
                    .flat_map(|members| members.iter().copied()),
            ),
        )
    }

    /// Adds `value`, returning whether it was not in the set yet. Looks it up first, switching a
    /// large array to the double hashed form.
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
            Repr::DoubleHashed(groups) => {
                let (key, member) = G::split(&value);
                groups.insert(key, member)
            }
        }
    }

    /// Adds `value`, which the caller guarantees isn't in the set yet, without looking for it in
    /// an array or switching it, see [`EdgeSet::push`]. Debug builds check this where it is cheap.
    pub fn push(&mut self, value: T) {
        match &mut self.0 {
            Repr::Flat(array) => {
                debug_assert!(
                    array.len() > MAX_SCANNED_LEN * 2 || !array.contains(&value),
                    "GroupedEdgeSet::push of a value that is already in the set"
                );
                array.push(value);
            }
            Repr::DoubleHashed(groups) => {
                let (key, member) = G::split(&value);
                let new = groups.insert(key, member);
                debug_assert!(
                    new,
                    "GroupedEdgeSet::push of a value that is already in the set"
                );
            }
        }
    }

    /// Removes `value`, returning whether it was in the set. Switches a large array to the double
    /// hashed form first.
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
            Repr::DoubleHashed(groups) => {
                let (key, member) = G::split(value);
                groups.remove(&key, &member)
            }
        }
    }

    /// Adds each value, like [`Self::insert`].
    pub fn extend(&mut self, iter: impl IntoIterator<Item = T>) {
        for value in iter {
            self.insert(value);
        }
    }

    /// Keeps only the elements for which `keep` returns true.
    ///
    /// If `keep` panics, the set stays consistent: the elements it rejected before are removed,
    /// all others (including the one it panicked on) are kept, and the length matches.
    pub fn retain(&mut self, mut keep: impl FnMut(&T) -> bool) {
        match &mut self.0 {
            Repr::Flat(array) => {
                /// Compacts the array in place: the kept elements move to the front. Dropping
                /// it, also when `keep` panics, moves the elements not visited yet down behind
                /// the kept ones and sets the length.
                struct Compact<'a, T: Copy, const INLINE: usize> {
                    array: &'a mut Array<T, INLINE>,
                    kept: usize,
                    next: usize,
                }
                impl<T: Copy, const INLINE: usize> Drop for Compact<'_, T, INLINE> {
                    fn drop(&mut self) {
                        let elements = self.array.as_mut_slice();
                        let len = elements.len();
                        elements.copy_within(self.next..len, self.kept);
                        self.array.set_len(self.kept + (len - self.next));
                    }
                }
                let len = array.len();
                let mut compact = Compact {
                    array,
                    kept: 0,
                    next: 0,
                };
                while compact.next < len {
                    let value = compact.array.as_mut_slice()[compact.next];
                    // `next` only moves past `value` once `keep` returned, so a panic keeps it.
                    if keep(&value) {
                        compact.array.as_mut_slice()[compact.kept] = value;
                        compact.kept += 1;
                    }
                    compact.next += 1;
                }
            }
            Repr::DoubleHashed(groups) => {
                let Groups {
                    singles,
                    multi,
                    len,
                } = &mut **groups;
                singles.retain(|&key, &mut member| {
                    let retained = keep(&G::join(key, member));
                    if !retained {
                        // Count the removal before the next call of `keep`, which may panic.
                        *len -= 1;
                    }
                    retained
                });
                // A group that shrinks to one member stays in `multi` until `keep` can't panic
                // anymore, so that nothing it kept is lost on unwind. A group that `keep` empties
                // is removed right away; one that `keep` panics on still holds that element.
                let mut left_single = false;
                multi.retain(|&key, members| {
                    members.retain(|&member| {
                        let retained = keep(&G::join(key, member));
                        if !retained {
                            *len -= 1;
                        }
                        retained
                    });
                    left_single |= members.len() == 1;
                    !members.is_empty()
                });
                if left_single {
                    groups.demote_singles();
                }
            }
        }
    }

    /// Flattens a double hashed set into an exactly sized array, and drops an array's spare
    /// capacity, see [`EdgeSet::shrink_to_fit`].
    pub fn shrink_to_fit(&mut self) {
        match &mut self.0 {
            Repr::Flat(array) => array.shrink_to_fit(),
            Repr::DoubleHashed(_) => {
                self.0 = Repr::Flat(self.to_array());
            }
        }
    }

    /// The elements in an exactly sized array.
    fn to_array(&self) -> Array<T, INLINE> {
        let mut array = Array::with_capacity(self.len());
        array.extend(self.iter());
        array
    }
}

impl<T: Copy + Eq + Hash, G: EdgeGroup<T>, const INLINE: usize> Clone
    for GroupedEdgeSet<T, G, INLINE>
{
    /// A flat, exactly sized copy.
    fn clone(&self) -> Self {
        Self(Repr::Flat(self.to_array()))
    }
}

impl<T: Copy + Eq + Hash + Debug, G: EdgeGroup<T>, const INLINE: usize> Debug
    for GroupedEdgeSet<T, G, INLINE>
{
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_set().entries(self.iter()).finish()
    }
}

impl<T: Copy + Eq + Hash, G: EdgeGroup<T>, const INLINE: usize> PartialEq
    for GroupedEdgeSet<T, G, INLINE>
{
    fn eq(&self, other: &Self) -> bool {
        self.len() == other.len() && self.iter().all(|value| other.contains(&value))
    }
}

impl<T: Copy + Eq + Hash, G: EdgeGroup<T>, const INLINE: usize> Eq
    for GroupedEdgeSet<T, G, INLINE>
{
}

impl<T: Copy + Eq + Hash, G: EdgeGroup<T>, const INLINE: usize> FromIterator<T>
    for GroupedEdgeSet<T, G, INLINE>
{
    /// Like [`EdgeSet`]'s: a flat, exactly sized set of the distinct values. Duplicates are found
    /// by scanning while there are at most 32 values, and with a hash set of the values after
    /// that. Both the array and the hash set are presized from the iterator's lower size bound.
    fn from_iter<I: IntoIterator<Item = T>>(iter: I) -> Self {
        let mut iter = iter.into_iter();
        let (lower, _) = iter.size_hint();
        let mut array = Array::with_capacity(lower);
        let new_seen = |capacity: usize| {
            hashbrown::HashSet::<T, BuildHasher>::with_capacity_and_hasher(
                capacity,
                Default::default(),
            )
        };
        let mut seen = (lower > MAX_SCANNED_LEN).then(|| new_seen(lower));
        while let Some(value) = iter.next() {
            if let Some(seen) = &mut seen {
                if seen.insert(value) {
                    array.push(value);
                }
            } else if !array.contains(&value) {
                array.push(value);
                if array.len() > MAX_SCANNED_LEN {
                    let mut hashed = new_seen(array.len() + iter.size_hint().0);
                    hashed.extend(array.iter().copied());
                    seen = Some(hashed);
                }
            }
        }
        drop(seen);
        array.shrink_to_fit();
        Self(Repr::Flat(array))
    }
}

impl<'a, T: Copy + Eq + Hash, G: EdgeGroup<T>, const INLINE: usize> IntoIterator
    for &'a GroupedEdgeSet<T, G, INLINE>
{
    type Item = T;
    type IntoIter = Iter<'a, T, G>;

    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}

impl<T: Copy + Eq + Hash, G: EdgeGroup<T>, const INLINE: usize> IntoIterator
    for GroupedEdgeSet<T, G, INLINE>
{
    type Item = T;
    type IntoIter = IntoIter<T, INLINE>;

    /// The elements, in no particular order. A double hashed set is flattened first.
    fn into_iter(self) -> Self::IntoIter {
        let array = match self.0 {
            Repr::Flat(array) => array,
            Repr::DoubleHashed(_) => self.to_array(),
        };
        IntoIter(array.into_iter())
    }
}

/// An owning iterator over a [`GroupedEdgeSet`]'s elements, in no particular order.
pub struct IntoIter<T, const INLINE: usize>(tiny_vec::IntoIter<T, INLINE, MAX_LEN, u32>);

impl<T: Copy, const INLINE: usize> Iterator for IntoIter<T, INLINE> {
    type Item = T;

    fn next(&mut self) -> Option<T> {
        self.0.next()
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.0.size_hint()
    }
}

impl<T: Copy, const INLINE: usize> ExactSizeIterator for IntoIter<T, INLINE> {}

impl<T: Copy, const INLINE: usize> FusedIterator for IntoIter<T, INLINE> {}

impl<T: Copy + Eq + Hash, G: EdgeGroup<T>, const INLINE: usize> ShrinkToFit
    for GroupedEdgeSet<T, G, INLINE>
{
    fn shrink_to_fit(&mut self) {
        GroupedEdgeSet::shrink_to_fit(self);
    }
}

impl<T: Copy + Eq + Hash + Encode, G: EdgeGroup<T>, const INLINE: usize> Encode
    for GroupedEdgeSet<T, G, INLINE>
{
    fn encode<E: Encoder>(&self, encoder: &mut E) -> Result<(), EncodeError> {
        self.len().encode(encoder)?;
        for value in self.iter() {
            value.encode(encoder)?;
        }
        Ok(())
    }
}

impl<Context, T: Decode<Context> + Copy + Eq + Hash, G: EdgeGroup<T>, const INLINE: usize>
    Decode<Context> for GroupedEdgeSet<T, G, INLINE>
{
    /// A flat set, decoded like an [`EdgeSet`].
    fn decode<D: Decoder<Context = Context>>(decoder: &mut D) -> Result<Self, DecodeError> {
        let len = usize::decode(decoder)?;
        if len > MAX_LEN {
            return Err(DecodeError::Other("GroupedEdgeSet too large"));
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
    GroupedEdgeSet<T, G, INLINE>,
    T: Decode<__Context> + Copy + Eq + Hash,
    G: EdgeGroup<T>,
    const INLINE: usize,
);

#[cfg(test)]
mod tests {
    use std::{
        collections::BTreeSet,
        panic::{AssertUnwindSafe, catch_unwind},
    };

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

    /// Groups values by their residue modulo 16; the member is the quotient.
    enum ByResidue {}

    const RESIDUES: u32 = 16;

    impl EdgeGroup<u32> for ByResidue {
        type Key = u32;
        type Member = u32;

        fn split(value: &u32) -> (u32, u32) {
            (value % RESIDUES, value / RESIDUES)
        }

        fn join(key: u32, member: u32) -> u32 {
            member * RESIDUES + key
        }
    }

    type Set<const INLINE: usize> = GroupedEdgeSet<u32, ByResidue, INLINE>;

    fn sorted<const INLINE: usize>(set: &Set<INLINE>) -> Vec<u32> {
        let mut elements: Vec<u32> = set.iter().collect();
        elements.sort_unstable();
        elements
    }

    /// Checks the double hashed form's invariants. Groups with a single member in `multi` are
    /// only allowed after a `retain` that panicked.
    fn check_invariants<const INLINE: usize>(set: &Set<INLINE>, singles_in_multi_allowed: bool) {
        let Repr::DoubleHashed(groups) = &set.0 else {
            return;
        };
        for (key, members) in &groups.multi {
            assert!(!groups.singles.contains_key(key), "key in both maps");
            assert!(!members.is_empty(), "empty group");
            assert!(
                singles_in_multi_allowed || members.len() >= 2,
                "single member in `multi`"
            );
        }
        let count = groups.singles.len() + groups.multi.values().map(|m| m.len()).sum::<usize>();
        assert_eq!(groups.len, count);
        assert_eq!(set.iter().count(), count);
    }

    /// The keys of the groups with a single member that are still in `multi` (after a `retain`
    /// that panicked), sorted.
    fn singles_in_multi<const INLINE: usize>(set: &Set<INLINE>) -> Vec<u32> {
        let Repr::DoubleHashed(groups) = &set.0 else {
            return Vec::new();
        };
        let mut keys: Vec<u32> = groups
            .multi
            .iter()
            .filter(|(_, members)| members.len() == 1)
            .map(|(&key, _)| key)
            .collect();
        keys.sort_unstable();
        keys
    }

    fn check_groups<const INLINE: usize>(set: &Set<INLINE>, model: &BTreeSet<u32>) {
        for residue in 0..RESIDUES + 1 {
            let mut found: Vec<u32> = set
                .group(&residue)
                .expect("the set is double hashed")
                .map(|member| ByResidue::join(residue, member))
                .collect();
            found.sort_unstable();
            let expected: Vec<u32> = model
                .iter()
                .copied()
                .filter(|v| v % RESIDUES == residue)
                .collect();
            assert_eq!(found, expected);
        }
    }

    fn random_ops<const INLINE: usize>(seed: u64, ops: usize, range: u32, check_every: usize) {
        let mut rng = Lcg(seed);
        let mut set = Set::<INLINE>::new();
        let mut model = BTreeSet::new();
        for op in 0..ops {
            let value = rng.next(range);
            let was_flat = !set.is_grouped();
            let len_before = set.len();
            let mut may_switch = false;
            match rng.next(12) {
                0..3 => {
                    assert_eq!(set.insert(value), model.insert(value));
                    may_switch = true;
                }
                3..6 => {
                    if model.insert(value) {
                        set.push(value);
                    }
                }
                6..8 => {
                    assert_eq!(set.remove(&value), model.remove(&value));
                    may_switch = true;
                }
                8 => {
                    set.retain(|v| v % 7 != value % 7);
                    model.retain(|v| v % 7 != value % 7);
                }
                9 if rng.next(2) == 0 => set.make_grouped(),
                9 => {
                    set.inflate();
                    may_switch = true;
                }
                10 if rng.next(16) == 0 => {
                    set.clear();
                    model.clear();
                }
                _ => {
                    if rng.next(4) == 0 {
                        set.shrink_to_fit();
                        assert!(!set.is_grouped());
                    }
                }
            }
            if was_flat && may_switch {
                // An array switches exactly when it had more than `MAX_SCANNED_LEN` elements.
                assert_eq!(set.is_grouped(), len_before > MAX_SCANNED_LEN);
            }
            check_invariants(&set, false);
            if set.is_grouped() {
                if op % check_every == 0 {
                    check_groups(&set, &model);
                }
            } else {
                assert!(set.group(&0).is_none());
            }
            assert_eq!(set.contains(&value), model.contains(&value));
            assert_eq!(set.len(), model.len());
            assert_eq!(set.iter().len(), model.len());
            assert!(sorted(&set).iter().eq(model.iter()));
        }
        assert_eq!(set.clone(), set);
        assert!(!set.clone().is_grouped());
        set.shrink_to_fit();
        assert!(!set.is_grouped());
        assert!(sorted(&set).iter().eq(model.iter()));
    }

    #[test]
    fn matches_a_btree_set() {
        let ops = if cfg!(miri) { 400 } else { 20_000 };
        for seed in 0..4 {
            random_ops::<0>(seed, ops, 300, 1);
            random_ops::<1>(seed, ops, 2000, 8);
            // At most 3 members per group: groups often switch between one and two members.
            random_ops::<0>(seed, ops, 3 * RESIDUES, 1);
        }
    }

    #[test]
    fn switches_like_an_edge_set() {
        // At most `MAX_SCANNED_LEN` elements: scanned, the array stays.
        let mut set: Set<0> = (0..MAX_SCANNED_LEN as u32).collect();
        assert!(!set.insert(0));
        assert!(!set.remove(&1000));
        set.inflate();
        assert!(!set.is_grouped());
        let at_limit = set.clone();

        // One more element: inserts, removals and inflating switch to the double hashed form.
        let mut inserted = at_limit.clone();
        assert!(inserted.insert(1000));
        assert!(!inserted.is_grouped());
        assert!(!inserted.insert(1000));
        assert!(inserted.is_grouped());

        let mut removed = at_limit.clone();
        removed.push(1000);
        assert!(removed.remove(&0));
        assert!(removed.is_grouped());
        assert_eq!(removed.len(), MAX_SCANNED_LEN);

        let mut inflated = at_limit.clone();
        inflated.push(1000);
        inflated.inflate();
        assert!(inflated.is_grouped());

        // Pushing never switches.
        let mut pushed = Set::<0>::new();
        for i in 0..1000 {
            pushed.push(i);
        }
        assert!(!pushed.is_grouped());
        assert_eq!(pushed.len(), 1000);

        // `make_grouped` switches any array, and flattening switches back.
        let mut small: Set<0> = [1, 2, 17].into_iter().collect();
        small.make_grouped();
        assert!(small.is_grouped());
        assert_eq!(small.group(&1).unwrap().count(), 2);
        small.shrink_to_fit();
        assert!(!small.is_grouped());
        assert_eq!(sorted(&small), [1, 2, 17]);
        assert!(small.group(&1).is_none());
    }

    #[test]
    fn collects_distinct_values_into_an_exactly_sized_array() {
        // Duplicates both while the values are scanned and after they are hashed, with an
        // understated size hint.
        let values = (0..10u32)
            .chain(0..100)
            .chain((0..100).rev())
            .filter(|_| true);
        let set: Set<0> = values.collect();
        assert!(!set.is_grouped());
        assert_eq!(set.len(), 100);
        assert_eq!(sorted(&set), (0..100).collect::<Vec<_>>());
        assert_eq!(set.heap_size(), 100 * size_of::<u32>());

        let small: Set<4> = [3, 1, 3, 2, 1].into_iter().collect();
        assert_eq!(sorted(&small), [1, 2, 3]);
        assert_eq!(small.heap_size(), 0);

        // Exact size hints above the scan limit: distinct values, and mostly duplicates.
        let distinct: Set<0> = (0..10_000u32).collect();
        assert_eq!(distinct.len(), 10_000);
        assert_eq!(distinct.heap_size(), 10_000 * size_of::<u32>());
        let duplicates: Set<0> = (0..10_000u32).map(|i| i % 50).collect();
        assert_eq!(sorted(&duplicates), (0..50).collect::<Vec<_>>());
        assert_eq!(duplicates.heap_size(), 50 * size_of::<u32>());
    }

    #[test]
    fn reports_the_allocations_of_the_double_hashed_form() {
        let mut set: Set<0> = (0..100).collect();
        set.make_grouped();
        let Repr::DoubleHashed(groups) = &set.0 else {
            unreachable!()
        };
        let members: usize = groups.multi.values().map(|m| m.allocation_size()).sum();
        assert!(members > 0);
        assert_eq!(
            set.heap_size(),
            size_of::<Groups<u32, u32>>()
                + groups.singles.allocation_size()
                + groups.multi.allocation_size()
                + members
        );
    }

    #[test]
    fn promotes_and_demotes_groups() {
        let mut set: Set<0> = (0..100).collect();
        set.make_grouped();
        let mut model: BTreeSet<u32> = (0..100).collect();
        let check = |set: &Set<0>, model: &BTreeSet<u32>| {
            check_invariants(set, false);
            check_groups(set, model);
            assert!(sorted(set).iter().eq(model.iter()));
        };
        // Group 3 holds 3, 19, 35, ... Shrink it to one member and grow it again, repeatedly.
        let others: Vec<u32> = (0..100).filter(|v| v % RESIDUES == 3 && *v != 3).collect();
        for round in 0..3 {
            for &v in &others {
                assert!(set.remove(&v) && model.remove(&v));
                check(&set, &model);
            }
            let Repr::DoubleHashed(groups) = &set.0 else {
                unreachable!()
            };
            assert_eq!(groups.singles.get(&3), Some(&0));
            // 1 -> 2 members by inserting, 2 -> 1 by removing, then by retaining.
            assert!(set.insert(19) && model.insert(19));
            check(&set, &model);
            assert!(set.remove(&3) && model.remove(&3));
            check(&set, &model);
            if round % 2 == 0 {
                set.push(3);
            } else {
                assert!(set.insert(3));
            }
            model.insert(3);
            check(&set, &model);
            set.retain(|&v| v != 19);
            model.retain(|&v| v != 19);
            check(&set, &model);
            // Empty the group, then refill it.
            assert!(set.remove(&3) && model.remove(&3));
            check(&set, &model);
            assert_eq!(set.group(&3).unwrap().count(), 0);
            for &v in std::iter::once(&3).chain(&others) {
                assert!(set.insert(v) && model.insert(v));
                check(&set, &model);
            }
        }
    }

    /// The double hashed set the panic tests start from: groups with one member (keys 0..4),
    /// groups the predicate reduces to one member (4..8) and groups it empties (8..12), each with
    /// 3 members, plus kept groups of 3 members (12..16).
    fn panic_test_set() -> (Set<0>, impl Fn(u32) -> bool) {
        let mut set = Set::<0>::new();
        for key in 0..4 {
            set.push(ByResidue::join(key, 0));
        }
        for key in 4..16 {
            for member in 0..3 {
                set.push(ByResidue::join(key, member));
            }
        }
        set.make_grouped();
        check_invariants(&set, false);
        let keep = |value: u32| {
            let (key, member) = ByResidue::split(&value);
            match key {
                4..8 => member == 0,
                8..12 => false,
                _ => true,
            }
        };
        (set, keep)
    }

    fn retain_panicking_on_call(panic_on: usize) {
        let (mut set, keep) = panic_test_set();
        let len = set.len();
        let mut accepted = Vec::new();
        let mut rejected = Vec::new();
        let mut panicked_on = None;
        let result = catch_unwind(AssertUnwindSafe(|| {
            set.retain(|&value| {
                if accepted.len() + rejected.len() + 1 == panic_on {
                    panicked_on = Some(value);
                    panic!("stop retaining");
                }
                if keep(value) {
                    accepted.push(value);
                    true
                } else {
                    rejected.push(value);
                    false
                }
            });
        }));
        assert!(result.is_err());
        let panicked_on = panicked_on.unwrap();
        assert_eq!(accepted.len() + rejected.len() + 1, panic_on);
        assert!(panic_on < len || !rejected.is_empty());

        let all: Vec<u32> = (0..4)
            .map(|key| ByResidue::join(key, 0))
            .chain((4..16).flat_map(|key| (0..3).map(move |m| ByResidue::join(key, m))))
            .collect();
        let mut model: BTreeSet<u32> = all.iter().copied().collect();
        for value in &rejected {
            model.remove(value);
        }
        // Accepted, unvisited and the panicking element are kept; rejected ones are gone.
        assert!(set.contains(&panicked_on));
        for value in &all {
            assert_eq!(set.contains(value), model.contains(value), "{value}");
        }
        assert!(sorted(&set).iter().eq(model.iter()));
        assert_eq!(set.len(), set.iter().count());
        check_invariants(&set, true);
        check_groups(&set, &model);

        // The set stays usable with groups reduced to one member left in `multi`. Removing the
        // last member of one of them empties it, the others stay where they are.
        let mut deferred = singles_in_multi(&set);
        if panic_on == len {
            // Every group but the one holding the last element was fully visited, so at least
            // three of the four groups reduced to one member are still in `multi`.
            assert!(deferred.len() >= 3, "{deferred:?}");
        }
        if let Some(&key) = deferred.first() {
            let members: Vec<u32> = set.group(&key).unwrap().collect();
            assert_eq!(members.len(), 1);
            let value = ByResidue::join(key, members[0]);
            assert!(set.remove(&value) && model.remove(&value));
            assert!(set.group(&key).unwrap().next().is_none());
            deferred.remove(0);
            assert_eq!(singles_in_multi(&set), deferred);
        }
        assert!(set.insert(1000) && model.insert(1000));
        check_invariants(&set, true);
        check_groups(&set, &model);
        // A successful `retain` moves the remaining single members out of `multi`.
        set.retain(|_| true);
        assert!(singles_in_multi(&set).is_empty());
        check_invariants(&set, false);
        check_groups(&set, &model);
        set.retain(|&v| keep(v));
        model.retain(|&v| keep(v));
        check_invariants(&set, false);
        check_groups(&set, &model);
        assert_eq!(set.len(), model.len());
    }

    #[test]
    #[cfg_attr(target_family = "wasm", ignore = "requires unwinding")]
    fn retain_keeps_the_set_consistent_if_it_panics() {
        let (set, _) = panic_test_set();
        let len = set.len();
        // On the last call, every group but the one holding the last element is fully visited:
        // several groups were reduced to one member and several emptied before the panic,
        // whatever the iteration order.
        retain_panicking_on_call(len);
        retain_panicking_on_call(len / 2);
        retain_panicking_on_call(1);
    }

    #[test]
    #[cfg_attr(target_family = "wasm", ignore = "requires unwinding")]
    fn flat_retain_keeps_the_set_consistent_if_it_panics() {
        let mut set: Set<0> = (0..20).collect();
        let mut calls = 0;
        let result = catch_unwind(AssertUnwindSafe(|| {
            set.retain(|&v| {
                calls += 1;
                assert!(calls < 10, "stop retaining");
                v % 2 == 0
            });
        }));
        assert!(result.is_err());
        // The 9 calls before the panic rejected the odd ones of 0..9, the element it panicked on
        // (9) and the ones not visited yet are kept.
        let expected: Vec<u32> = (0..20).filter(|v| !matches!(v, 1 | 3 | 5 | 7)).collect();
        assert_eq!(sorted(&set), expected);
        assert_eq!(set.len(), expected.len());
        assert_eq!(set.iter().count(), set.len());
    }

    #[test]
    fn double_hashed_encodes_like_a_flat_set() {
        let mut set: Set<1> = (0..100).collect();
        let config = bincode::config::standard();
        let flat = bincode::encode_to_vec(&set, config).unwrap();
        set.make_grouped();
        assert!(set.heap_size() > 0);
        let encoded = bincode::encode_to_vec(&set, config).unwrap();
        let (decoded, _): (Set<1>, _) = bincode::decode_from_slice(&encoded, config).unwrap();
        assert!(!decoded.is_grouped() && decoded.len() == 100);
        assert_eq!(decoded, set);
        let (from_flat, _): (Set<1>, _) = bincode::decode_from_slice(&flat, config).unwrap();
        assert_eq!(from_flat, set);
        let owned: BTreeSet<u32> = set.clone().into_iter().collect();
        assert_eq!(owned, (0..100).collect());
        let owned: BTreeSet<u32> = set.into_iter().collect();
        assert_eq!(owned, (0..100).collect());
    }
}
