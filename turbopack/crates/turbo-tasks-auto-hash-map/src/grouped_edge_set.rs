//! An [`EdgeSet`] that can also be stored grouped: a hash map from a group key to the set of the
//! group's members, for looking up all elements of one group.
//!
//! Until [`GroupedEdgeSet::make_grouped`] is called it is a plain [`EdgeSet`] (a flat array,
//! inflated to a hash table while it is being changed). Only that call groups it. It then stays
//! grouped through inserts, pushes and removals, until [`GroupedEdgeSet::shrink_to_fit`] flattens
//! it again (or it is cleared).
//!
//! The elements are split into a group key and a member by an [`EdgeGroup`]. A grouped set stores
//! only the members per group, so it can't hand out references to elements: unlike
//! [`EdgeSet::iter`], [`GroupedEdgeSet::iter`] yields elements by value. A group's members are kept
//! in an [`AutoSet`] with one inline member (a list, then a hash set when it is large), so a group
//! with a single member doesn't allocate.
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
use hashbrown::HashMap;
use rustc_hash::FxHasher;
use shrink_to_fit::ShrinkToFit;

use crate::{AutoSet, BackingMapStorage, EdgeSet, MAX_USEFUL_LINEAR_SCAN, edge_set};

/// How a [`GroupedEdgeSet`] splits its elements into a group key and a member. Implemented by a
/// marker type. `join(split(value))` must give `value` back.
pub trait EdgeGroup<T> {
    type Key: Copy + Eq + Hash;
    type Member: Copy + Eq + Hash;

    fn split(value: &T) -> (Self::Key, Self::Member);
    fn join(key: Self::Key, member: Self::Member) -> T;
}

type BuildHasher = BuildHasherDefault<FxHasher>;

/// The members of one group.
type Members<M> = AutoSet<M, BuildHasher, 1>;

/// The grouped form: the members by group, and the number of elements.
struct Groups<K, M> {
    map: HashMap<K, Members<M>, BuildHasher>,
    len: usize,
}

/// A set of `Copy` values for a task's dependency edges that can be grouped, see the module docs.
pub struct GroupedEdgeSet<T, G: EdgeGroup<T>, const INLINE: usize = 0>(Repr<T, G, INLINE>);

enum Repr<T, G: EdgeGroup<T>, const INLINE: usize> {
    Edges(EdgeSet<T, INLINE>),
    Grouped(Box<Groups<G::Key, G::Member>>),
}

impl<T, G: EdgeGroup<T>, const INLINE: usize> Default for GroupedEdgeSet<T, G, INLINE> {
    fn default() -> Self {
        Self::new()
    }
}

/// An iterator over a [`GroupedEdgeSet`]'s elements, by value, in no particular order.
pub struct Iter<'a, T, G: EdgeGroup<T>>(IterInner<'a, T, G>);

enum IterInner<'a, T, G: EdgeGroup<T>> {
    Edges(edge_set::Iter<'a, T>),
    Grouped {
        groups: hashbrown::hash_map::Iter<'a, G::Key, Members<G::Member>>,
        current: Option<CurrentGroup<'a, G::Key, G::Member>>,
        remaining: usize,
    },
}

/// The iterator of the backing map of a group's members.
type MembersIter<'a, M> = <HashMap<M, (), BuildHasher> as BackingMapStorage<M, ()>>::Iter<'a>;

/// The group an [`Iter`] is in, and the iterator of its remaining members.
type CurrentGroup<'a, K, M> = (K, crate::set::Iter<MembersIter<'a, M>>);

impl<T: Copy, G: EdgeGroup<T>> Iterator for Iter<'_, T, G> {
    type Item = T;

    fn next(&mut self) -> Option<T> {
        match &mut self.0 {
            IterInner::Edges(iter) => iter.next().copied(),
            IterInner::Grouped {
                groups,
                current,
                remaining,
            } => loop {
                if let Some((key, members)) = current
                    && let Some(&member) = members.next()
                {
                    *remaining -= 1;
                    return Some(G::join(*key, member));
                }
                let (&key, members) = groups.next()?;
                *current = Some((key, members.iter()));
            },
        }
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        match &self.0 {
            IterInner::Edges(iter) => iter.size_hint(),
            IterInner::Grouped { remaining, .. } => (*remaining, Some(*remaining)),
        }
    }
}

impl<T: Copy, G: EdgeGroup<T>> ExactSizeIterator for Iter<'_, T, G> {}

impl<T: Copy, G: EdgeGroup<T>> FusedIterator for Iter<'_, T, G> {}

impl<T, G: EdgeGroup<T>, const INLINE: usize> GroupedEdgeSet<T, G, INLINE> {
    pub const fn new() -> Self {
        Self(Repr::Edges(EdgeSet::new()))
    }

    /// An empty flat set with room for `capacity` elements, see [`EdgeSet::with_capacity`].
    pub fn with_capacity(capacity: usize) -> Self {
        Self(Repr::Edges(EdgeSet::with_capacity(capacity)))
    }

    /// Whether the elements are grouped, see [`GroupedEdgeSet::make_grouped`].
    pub fn is_grouped(&self) -> bool {
        matches!(self.0, Repr::Grouped(_))
    }

    /// Whether the elements are in a (not grouped) hash table, i.e. the set is inflated.
    pub fn is_hash_table(&self) -> bool {
        matches!(&self.0, Repr::Edges(set) if set.is_hash_table())
    }

    #[inline]
    pub fn len(&self) -> usize {
        match &self.0 {
            Repr::Edges(set) => set.len(),
            Repr::Grouped(groups) => groups.len,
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
            Repr::Edges(set) => IterInner::Edges(set.iter()),
            Repr::Grouped(groups) => IterInner::Grouped {
                groups: groups.map.iter(),
                current: None,
                remaining: groups.len,
            },
        })
    }

    /// Bytes this set owns on the heap. Excludes heap memory owned by the elements. An estimate
    /// for a grouped set: the groups' member sets don't report their allocations, so a list of
    /// members is counted at its length and a hash set at its length divided by the maximum load
    /// factor (7/8), with a control byte per bucket.
    pub fn heap_size(&self) -> usize {
        match &self.0 {
            Repr::Edges(set) => set.heap_size(),
            Repr::Grouped(groups) => {
                let member = size_of::<G::Member>();
                size_of::<Groups<G::Key, G::Member>>()
                    + groups.map.allocation_size()
                    + groups
                        .map
                        .values()
                        .map(|members| match members.len() {
                            0..=1 => 0,
                            len if len <= MAX_USEFUL_LINEAR_SCAN => len * member,
                            len => len.div_ceil(7) * 8 * (member + 1),
                        })
                        .sum::<usize>()
            }
        }
    }

    /// Whether `value` is in the set: a hash lookup while inflated or grouped, a scan otherwise.
    pub fn contains(&self, value: &T) -> bool {
        match &self.0 {
            Repr::Edges(set) => set.contains(value),
            Repr::Grouped(groups) => {
                let (key, member) = G::split(value);
                groups
                    .map
                    .get(&key)
                    .is_some_and(|members| members.contains(&member))
            }
        }
    }

    /// Switches a large flat set to a hash table, see [`EdgeSet::inflate`]. A grouped set stays
    /// grouped.
    pub fn inflate(&mut self) {
        if let Repr::Edges(set) = &mut self.0 {
            set.inflate();
        }
    }

    /// Groups the set, for [`Self::group`]. It stays grouped through inserts, pushes and removals,
    /// until [`Self::shrink_to_fit`] flattens it (or it is cleared). The previous array or hash
    /// table is freed before this returns. Does nothing if the set is already grouped.
    pub fn make_grouped(&mut self) {
        let Repr::Edges(set) = &self.0 else {
            return;
        };
        let mut map: HashMap<G::Key, Members<G::Member>, BuildHasher> = HashMap::default();
        for value in set.iter() {
            let (key, member) = G::split(value);
            map.entry(key).or_default().insert(member);
        }
        map.shrink_to_fit();
        let len = set.len();
        self.0 = Repr::Grouped(Box::new(Groups { map, len }));
    }

    /// The members of group `key`, or `None` if the set isn't grouped (see
    /// [`Self::make_grouped`]).
    pub fn group(&self, key: &G::Key) -> Option<impl Iterator<Item = G::Member> + '_> {
        let Repr::Grouped(groups) = &self.0 else {
            return None;
        };
        Some(
            groups
                .map
                .get(key)
                .into_iter()
                .flat_map(|members| members.iter().copied()),
        )
    }

    /// Adds `value`, returning whether it was not in the set yet. Looks it up first, inflating a
    /// large flat set.
    pub fn insert(&mut self, value: T) -> bool {
        match &mut self.0 {
            Repr::Edges(set) => set.insert(value),
            Repr::Grouped(groups) => {
                let (key, member) = G::split(&value);
                let new = groups.map.entry(key).or_default().insert(member);
                groups.len += new as usize;
                new
            }
        }
    }

    /// Adds `value`, which the caller guarantees isn't in the set yet, see [`EdgeSet::push`].
    pub fn push(&mut self, value: T) {
        match &mut self.0 {
            Repr::Edges(set) => set.push(value),
            Repr::Grouped(groups) => {
                let (key, member) = G::split(&value);
                let new = groups.map.entry(key).or_default().insert(member);
                debug_assert!(
                    new,
                    "GroupedEdgeSet::push of a value that is already in the set"
                );
                groups.len += new as usize;
            }
        }
    }

    /// Removes `value`, returning whether it was in the set. Inflates a large flat set first.
    pub fn remove(&mut self, value: &T) -> bool {
        match &mut self.0 {
            Repr::Edges(set) => set.remove(value),
            Repr::Grouped(groups) => {
                let (key, member) = G::split(value);
                let hashbrown::hash_map::Entry::Occupied(mut entry) = groups.map.entry(key) else {
                    return false;
                };
                if !entry.get_mut().remove(&member) {
                    return false;
                }
                if entry.get().is_empty() {
                    entry.remove();
                }
                groups.len -= 1;
                true
            }
        }
    }

    /// Adds each value, like [`Self::insert`].
    pub fn extend(&mut self, iter: impl IntoIterator<Item = T>) {
        for value in iter {
            self.insert(value);
        }
    }

    /// Keeps only the elements for which `keep` returns true. If `keep` panics, the elements it
    /// rejected before are already removed.
    pub fn retain(&mut self, mut keep: impl FnMut(&T) -> bool) {
        match &mut self.0 {
            Repr::Edges(set) => set.retain(keep),
            Repr::Grouped(groups) => {
                let len = &mut groups.len;
                groups.map.retain(|&key, members| {
                    members.retain(|&member| {
                        let retained = keep(&G::join(key, member));
                        if !retained {
                            // Count the removal before the next call of `keep`, which may panic.
                            *len -= 1;
                        }
                        retained
                    });
                    !members.is_empty()
                });
            }
        }
    }

    /// Flattens a grouped set or a hash table into an exactly sized array, and drops an array's
    /// spare capacity, see [`EdgeSet::shrink_to_fit`].
    pub fn shrink_to_fit(&mut self) {
        match &mut self.0 {
            Repr::Edges(set) => set.shrink_to_fit(),
            Repr::Grouped(_) => {
                let mut set = EdgeSet::with_capacity(self.len());
                for value in self.iter() {
                    set.push(value);
                }
                self.0 = Repr::Edges(set);
            }
        }
    }
}

impl<T: Copy + Eq + Hash, G: EdgeGroup<T>, const INLINE: usize> Clone
    for GroupedEdgeSet<T, G, INLINE>
{
    /// A flat, exactly sized copy.
    fn clone(&self) -> Self {
        let mut set = EdgeSet::with_capacity(self.len());
        for value in self.iter() {
            set.push(value);
        }
        Self(Repr::Edges(set))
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
    /// Like [`EdgeSet`]'s: a flat, exactly sized set.
    fn from_iter<I: IntoIterator<Item = T>>(iter: I) -> Self {
        Self(Repr::Edges(iter.into_iter().collect()))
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

    /// The elements, in no particular order. A grouped set is flattened first.
    fn into_iter(mut self) -> Self::IntoIter {
        self.shrink_to_fit();
        let Repr::Edges(set) = self.0 else {
            unreachable!("shrinking flattens the set")
        };
        IntoIter(set.into_iter())
    }
}

/// An owning iterator over a [`GroupedEdgeSet`]'s elements, in no particular order.
pub struct IntoIter<T, const INLINE: usize>(edge_set::IntoIter<T, INLINE>);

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
    fn decode<D: Decoder<Context = Context>>(decoder: &mut D) -> Result<Self, DecodeError> {
        Ok(Self(Repr::Edges(EdgeSet::decode(decoder)?)))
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

    fn check_groups<const INLINE: usize>(set: &Set<INLINE>, model: &BTreeSet<u32>) {
        for residue in 0..RESIDUES + 1 {
            let mut found: Vec<u32> = set
                .group(&residue)
                .expect("the set is grouped")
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
        let mut grouped = false;
        for op in 0..ops {
            let value = rng.next(range);
            match rng.next(12) {
                0..3 => assert_eq!(set.insert(value), model.insert(value)),
                3..6 => {
                    if model.insert(value) {
                        set.push(value);
                    }
                }
                6..8 => assert_eq!(set.remove(&value), model.remove(&value)),
                8 => {
                    set.retain(|v| v % 7 != value % 7);
                    model.retain(|v| v % 7 != value % 7);
                }
                9 if rng.next(2) == 0 => {
                    set.make_grouped();
                    grouped = true;
                }
                9 => set.inflate(),
                10 if rng.next(16) == 0 => {
                    set.clear();
                    model.clear();
                    grouped = false;
                }
                _ => {
                    if rng.next(4) == 0 {
                        set.shrink_to_fit();
                        grouped = false;
                    }
                }
            }
            assert_eq!(set.is_grouped(), grouped);
            assert!(!(grouped && set.is_hash_table()));
            if grouped {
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
        assert!(!set.is_grouped() && !set.is_hash_table());
        assert!(sorted(&set).iter().eq(model.iter()));
    }

    #[test]
    fn matches_a_btree_set() {
        let ops = if cfg!(miri) { 400 } else { 20_000 };
        for seed in 0..4 {
            random_ops::<0>(seed, ops, 300, 1);
            random_ops::<1>(seed, ops, 2000, 8);
        }
    }

    #[test]
    fn grouping_lasts_until_flattened() {
        let n = if cfg!(miri) { 300 } else { 10_000 };
        for from_hashed in [false, true] {
            let mut set = Set::<1>::new();
            for i in 0..n {
                set.push(i);
            }
            if from_hashed {
                assert!(set.remove(&0));
                assert!(set.is_hash_table());
                set.push(0);
            }
            set.make_grouped();
            assert!(set.is_grouped() && !set.is_hash_table());
            set.make_grouped();
            assert!(set.insert(n) && !set.insert(n));
            set.push(n + 1);
            assert!(set.remove(&5) && !set.remove(&5));
            set.inflate();
            set.retain(|&v| v != 7);
            assert!(set.is_grouped());
            assert_eq!(set.len(), n as usize);
            assert!(set.heap_size() > 0);
            let mut group: Vec<u32> = set.group(&3).unwrap().collect();
            group.sort_unstable();
            assert!(
                group
                    .iter()
                    .copied()
                    .eq((0..=n / RESIDUES).filter(|&m| m * 16 + 3 <= n + 1))
            );
            assert_eq!(set.group(&(RESIDUES + 1)).unwrap().count(), 0);
            // Removing a group's last member removes the group.
            for member in group {
                assert!(set.remove(&ByResidue::join(3, member)));
            }
            assert_eq!(set.group(&3).unwrap().count(), 0);
            let copy: BTreeSet<u32> = set.iter().collect();
            assert_eq!(set.clone(), set);
            set.shrink_to_fit();
            assert!(!set.is_grouped() && !set.is_hash_table());
            assert_eq!(set.iter().collect::<BTreeSet<u32>>(), copy);
            set.make_grouped();
            set.clear();
            assert!(!set.is_grouped() && set.is_empty() && set.heap_size() == 0);
        }
    }

    #[test]
    #[cfg_attr(target_family = "wasm", ignore = "requires unwinding")]
    fn grouped_retain_counts_removed_elements_if_it_panics() {
        let mut set: Set<1> = [1, 17].into_iter().collect();
        set.make_grouped();
        let mut calls = 0;
        let result = catch_unwind(AssertUnwindSafe(|| {
            set.retain(|_| {
                calls += 1;
                assert!(calls < 2, "stop retaining");
                false
            });
        }));
        assert!(result.is_err());
        assert_eq!(set.len(), 1);
        assert_eq!(set.iter().len(), 1);
        assert_eq!(set.iter().count(), 1);
    }

    #[test]
    fn grouped_encodes_like_a_flat_set() {
        let mut set: Set<1> = (0..100).collect();
        let config = bincode::config::standard();
        let flat = bincode::encode_to_vec(&set, config).unwrap();
        set.make_grouped();
        let encoded = bincode::encode_to_vec(&set, config).unwrap();
        let (decoded, _): (Set<1>, _) = bincode::decode_from_slice(&encoded, config).unwrap();
        assert!(!decoded.is_grouped() && decoded.len() == 100);
        assert_eq!(decoded, set);
        let (from_flat, _): (Set<1>, _) = bincode::decode_from_slice(&flat, config).unwrap();
        assert_eq!(from_flat, set);
    }
}
