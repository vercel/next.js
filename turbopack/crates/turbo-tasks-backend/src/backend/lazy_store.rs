//! Storage for a task's lazily-present fields.
//!
//! Each lazy field of the task storage schema has a tag, its position in the schema. A
//! [`LazyStore`] holds the fields that are present in one heap allocation of slots, in tag order,
//! and a bitmap of which tags are present. A field's slot is found from the bitmap alone: its index
//! is the number of present fields with a lower tag.
//!
//! Unlike a vector of a `LazyField` enum, a slot carries no discriminant: the bitmap says which
//! field each slot holds. That saves the enum's 8 bytes of tag and padding per field, and checking
//! whether a field is present is a single bit test instead of a scan.
//!
//! A slot is a union with a member per field (see [`LazySchema`]), so it is exactly as large and as
//! aligned as the largest field. Each field has a zero-sized key (see [`LazyKey`]) that names its
//! tag, its type, and its member of the union.

use std::{
    alloc::{Layout, alloc, dealloc, realloc},
    marker::PhantomData,
    mem::{self, ManuallyDrop},
    ptr::{self, NonNull},
};

/// What a [`LazyStore`] needs to know about the schema of its fields.
///
/// # Safety
/// `drop_slot` must drop exactly the member that the schema's [`LazyKey`] for `tag` projects to.
pub(crate) unsafe trait LazySchema {
    /// A union with a `ManuallyDrop` member for each field.
    type Slot;

    /// Drops the field with tag `tag` stored in `slot`.
    ///
    /// # Safety
    /// `slot` must hold an initialized value of `tag`'s member, which is dropped in place.
    unsafe fn drop_slot(tag: u8, slot: *mut Self::Slot);
}

/// A field of the schema `S`, implemented by a zero-sized type per field.
///
/// # Safety
/// `TAG` must be unique among the keys of `S` and less than 64, and `member` must project to the
/// member of the slot union that [`LazySchema::drop_slot`] drops for `TAG`.
pub(crate) unsafe trait LazyKey<S: LazySchema>: Copy {
    /// The field's type.
    type Value;
    /// The field's tag: its position in the schema.
    const TAG: u8;
    const BIT: u64 = 1 << Self::TAG;

    /// The field's member of a slot.
    ///
    /// # Safety
    /// `slot` must point to a slot within an allocation.
    unsafe fn member(slot: *mut S::Slot) -> *mut ManuallyDrop<Self::Value>;
}

/// A task's lazily-present fields. See the [module docs](self).
pub(crate) struct LazyStore<S: LazySchema> {
    /// The slots of the present fields, in tag order, exactly as many as `present` has bits set.
    /// `None` when no field is present.
    slots: Option<NonNull<S::Slot>>,
    /// Bit `i` is set when the field with tag `i` is present.
    present: u64,
    _schema: PhantomData<S>,
}

// SAFETY: a `LazyStore` owns its fields like a `Vec` would; every lazy field type of the schema is
// `Send` and `Sync` (the task storage is shared between threads).
unsafe impl<S: LazySchema> Send for LazyStore<S> {}
// SAFETY: see above.
unsafe impl<S: LazySchema> Sync for LazyStore<S> {}

impl<S: LazySchema> Default for LazyStore<S> {
    fn default() -> Self {
        Self {
            slots: None,
            present: 0,
            _schema: PhantomData,
        }
    }
}

impl<S: LazySchema> LazyStore<S> {
    /// The number of present fields.
    pub(crate) fn len(&self) -> usize {
        self.present.count_ones() as usize
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.present == 0
    }

    /// The bytes of the heap allocation.
    #[cfg(test)]
    pub(crate) fn heap_size(&self) -> usize {
        self.len() * size_of::<S::Slot>()
    }

    pub(crate) fn contains<K: LazyKey<S>>(&self, _key: K) -> bool {
        self.present & K::BIT != 0
    }

    /// The slot index of a field with tag bit `bit`, present or not.
    fn index_of(&self, bit: u64) -> usize {
        (self.present & (bit - 1)).count_ones() as usize
    }

    fn slot_ptr(&self, index: usize) -> *mut S::Slot {
        debug_assert!(index < self.len());
        // SAFETY: `index` is within the allocation, which exists while any field is present.
        unsafe { self.slots.unwrap_unchecked().as_ptr().add(index) }
    }

    /// Reallocates the slots from `old_len` to `new_len`.
    fn resize(&mut self, old_len: usize, new_len: usize) {
        let layout = |len| Layout::array::<S::Slot>(len).unwrap();
        self.slots = match (self.slots, new_len) {
            (None, 0) => None,
            (Some(slots), 0) => {
                // SAFETY: allocated with `layout(old_len)`.
                unsafe { dealloc(slots.as_ptr().cast(), layout(old_len)) };
                None
            }
            (None, _) => {
                // SAFETY: the layout isn't zero-sized.
                let slots = unsafe { alloc(layout(new_len)) };
                Some(
                    NonNull::new(slots.cast())
                        .unwrap_or_else(|| std::alloc::handle_alloc_error(layout(new_len))),
                )
            }
            (Some(slots), _) => {
                // SAFETY: allocated with `layout(old_len)`, and the new size isn't zero.
                let slots = unsafe {
                    realloc(
                        slots.as_ptr().cast(),
                        layout(old_len),
                        layout(new_len).size(),
                    )
                };
                Some(
                    NonNull::new(slots.cast())
                        .unwrap_or_else(|| std::alloc::handle_alloc_error(layout(new_len))),
                )
            }
        };
    }

    pub(crate) fn get<K: LazyKey<S>>(&self, key: K) -> Option<&K::Value> {
        if !self.contains(key) {
            return None;
        }
        // SAFETY: the field is present, so its slot's `K` member is initialized.
        Some(unsafe { &**K::member(self.slot_ptr(self.index_of(K::BIT))) })
    }

    pub(crate) fn get_mut<K: LazyKey<S>>(&mut self, key: K) -> Option<&mut K::Value> {
        if !self.contains(key) {
            return None;
        }
        // SAFETY: as in `get`, and `&mut self` makes the access unique.
        Some(unsafe { &mut **K::member(self.slot_ptr(self.index_of(K::BIT))) })
    }

    /// Stores the field, returning its previous value.
    pub(crate) fn insert<K: LazyKey<S>>(&mut self, key: K, value: K::Value) -> Option<K::Value> {
        if let Some(old) = self.get_mut(key) {
            return Some(mem::replace(old, value));
        }
        // SAFETY: the field is absent; its new slot is initialized through its member right away.
        unsafe {
            ptr::write(
                K::member(self.insert_uninit(K::BIT)),
                ManuallyDrop::new(value),
            )
        };
        None
    }

    /// Returns the field, inserting `create()` first if it is absent.
    pub(crate) fn get_or_insert_with<K: LazyKey<S>>(
        &mut self,
        key: K,
        create: impl FnOnce() -> K::Value,
    ) -> &mut K::Value {
        if !self.contains(key) {
            let value = create();
            // SAFETY: as in `insert`.
            unsafe {
                ptr::write(
                    K::member(self.insert_uninit(K::BIT)),
                    ManuallyDrop::new(value),
                )
            };
        }
        self.get_mut(key).unwrap()
    }

    /// Removes the field, returning it.
    pub(crate) fn remove<K: LazyKey<S>>(&mut self, _key: K) -> Option<K::Value> {
        let mut slot = self.remove_slot(K::BIT)?;
        // SAFETY: the removed slot holds the field's member, now owned by the caller.
        Some(unsafe { ManuallyDrop::into_inner(ptr::read(K::member(&raw mut slot))) })
    }

    /// Makes room for the absent field whose bit is `bit` and marks it present, returning its
    /// uninitialized slot.
    ///
    /// # Safety
    /// The field must be absent, and the caller must initialize its member before the store is used
    /// again.
    unsafe fn insert_uninit(&mut self, bit: u64) -> *mut S::Slot {
        debug_assert!(self.present & bit == 0);
        let len = self.len();
        let index = self.index_of(bit);
        self.resize(len, len + 1);
        self.present |= bit;
        // SAFETY: the allocation now has `len + 1` slots; the ones from `index` move up by one.
        unsafe {
            let at = self.slots.unwrap_unchecked().as_ptr().add(index);
            ptr::copy(at, at.add(1), len - index);
            at
        }
    }

    /// Adds a field that is absent.
    ///
    /// # Safety
    /// `slot` must hold an initialized value of the member for the tag whose bit is `bit`, which
    /// must not be present.
    unsafe fn insert_new(&mut self, bit: u64, slot: S::Slot) {
        // SAFETY: by the caller's contract; the new slot is written right away.
        unsafe { ptr::write(self.insert_uninit(bit), slot) };
    }

    /// Removes the slot of the tag whose bit is `bit`, if present. The caller owns its value.
    fn remove_slot(&mut self, bit: u64) -> Option<S::Slot> {
        if self.present & bit == 0 {
            return None;
        }
        let len = self.len();
        let index = self.index_of(bit);
        // SAFETY: the slot at `index` is the field's; the ones after it move down by one before the
        // allocation shrinks.
        let slot = unsafe {
            let at = self.slot_ptr(index);
            let slot = ptr::read(at);
            ptr::copy(at.add(1), at, len - index - 1);
            slot
        };
        self.present &= !bit;
        self.resize(len, len - 1);
        Some(slot)
    }

    /// The present fields' tags and slots, in tag order.
    pub(crate) fn iter_slots(&self) -> impl Iterator<Item = (u8, *mut S::Slot)> + '_ {
        let mut remaining = self.present;
        (0..self.len()).map(move |index| {
            let tag = remaining.trailing_zeros() as u8;
            remaining &= remaining - 1;
            (tag, self.slot_ptr(index))
        })
    }

    /// Adds a field from its tag and slot, returning the slot it replaced.
    ///
    /// # Safety
    /// `slot` must hold an initialized value of `tag`'s member.
    pub(crate) unsafe fn insert_slot(&mut self, tag: u8, slot: S::Slot) -> Option<S::Slot> {
        let bit = 1u64 << tag;
        if self.present & bit != 0 {
            let at = self.slot_ptr(self.index_of(bit));
            // SAFETY: the existing slot holds the same field, which the caller now owns.
            return Some(unsafe { ptr::replace(at, slot) });
        }
        // SAFETY: by the caller's contract, and the field is absent.
        unsafe { self.insert_new(bit, slot) };
        None
    }

    /// Keeps the fields for which `keep` returns true, dropping the others, and shrinks the
    /// allocation to fit.
    ///
    /// `keep` gets each present field's tag and slot, and may modify the field in place.
    pub(crate) fn retain(&mut self, mut keep: impl FnMut(u8, *mut S::Slot) -> bool) {
        let len = self.len();
        let Some(base) = self.slots else {
            return;
        };
        let base = base.as_ptr();
        let mut remaining = self.present;
        let mut kept = 0;
        for index in 0..len {
            let tag = remaining.trailing_zeros() as u8;
            remaining &= remaining - 1;
            // SAFETY: `index < len`, the number of slots allocated.
            let at = unsafe { base.add(index) };
            if keep(tag, at) {
                if kept != index {
                    // SAFETY: `kept < index`, so the slot moves down into one already vacated.
                    unsafe { ptr::copy_nonoverlapping(at, base.add(kept), 1) };
                }
                kept += 1;
            } else {
                // SAFETY: the slot holds the field with tag `tag`, which is dropped and forgotten.
                unsafe { S::drop_slot(tag, at) };
                self.present &= !(1u64 << tag);
            }
        }
        self.resize(len, kept);
    }

    /// Moves all of `other`'s fields into `self` with a single allocation, if none of them are
    /// present in `self`; otherwise returns `other` unchanged.
    ///
    /// Restoring a task adds one category's fields to a store that may already hold the other's,
    /// which would otherwise reallocate for every field.
    pub(crate) fn try_absorb(&mut self, mut other: Self) -> Result<(), Self> {
        if self.present & other.present != 0 {
            return Err(other);
        }
        if other.is_empty() {
            return Ok(());
        }
        if self.is_empty() {
            *self = other;
            return Ok(());
        }
        let (self_len, other_len) = (self.len(), other.len());
        let len = self_len + other_len;
        let layout = Layout::array::<S::Slot>(len).unwrap();
        // SAFETY: the layout isn't zero-sized.
        let merged = unsafe { alloc(layout) }.cast::<S::Slot>();
        if merged.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        // Merge the two tag-ordered slot arrays. The tags are disjoint, so each slot is copied
        // once.
        let (mut a, mut b) = (self.present, other.present);
        let (mut ai, mut bi) = (0, 0);
        for index in 0..len {
            let from_self = b == 0 || (a != 0 && a.trailing_zeros() < b.trailing_zeros());
            // SAFETY: `ai < self_len` and `bi < other_len` while their bitmaps have bits left, and
            // `index < len`; the slots are moved bitwise, ownership passing to `merged`.
            unsafe {
                if from_self {
                    ptr::copy_nonoverlapping(self.slot_ptr(ai), merged.add(index), 1);
                    a &= a - 1;
                    ai += 1;
                } else {
                    ptr::copy_nonoverlapping(other.slot_ptr(bi), merged.add(index), 1);
                    b &= b - 1;
                    bi += 1;
                }
            }
        }
        // Free both old allocations without dropping the fields, which `merged` now owns.
        let present = self.present | other.present;
        self.present = 0;
        self.resize(self_len, 0);
        other.present = 0;
        other.resize(other_len, 0);
        self.slots = Some(NonNull::new(merged).unwrap());
        self.present = present;
        Ok(())
    }

    /// Removes all fields, returning their tags and slots in tag order. The caller owns their
    /// values.
    pub(crate) fn drain(&mut self) -> impl Iterator<Item = (u8, S::Slot)> + use<S> {
        let fields: Vec<_> = self
            .iter_slots()
            // SAFETY: each slot is read once, and ownership passes to the caller.
            .map(|(tag, slot)| (tag, unsafe { ptr::read(slot) }))
            .collect();
        let len = self.len();
        self.present = 0;
        self.resize(len, 0);
        fields.into_iter()
    }
}

impl<S: LazySchema, K: LazyKey<S>> std::ops::Index<K> for LazyStore<S> {
    type Output = K::Value;

    /// Panics if the field is absent.
    fn index(&self, key: K) -> &K::Value {
        self.get(key).expect("lazy field is not present")
    }
}

impl<S: LazySchema, K: LazyKey<S>> std::ops::IndexMut<K> for LazyStore<S> {
    /// Panics if the field is absent.
    fn index_mut(&mut self, key: K) -> &mut K::Value {
        self.get_mut(key).expect("lazy field is not present")
    }
}

impl<S: LazySchema> Drop for LazyStore<S> {
    fn drop(&mut self) {
        for (tag, slot) in self.iter_slots() {
            // SAFETY: each present slot holds its tag's type, dropped once here.
            unsafe { S::drop_slot(tag, slot) };
        }
        let len = self.len();
        self.present = 0;
        self.resize(len, 0);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    static DROPS: AtomicUsize = AtomicUsize::new(0);

    /// A field type that counts its drops.
    #[derive(Debug, PartialEq)]
    struct Counted(u64);

    impl Drop for Counted {
        fn drop(&mut self) {
            DROPS.fetch_add(1, Ordering::Relaxed);
        }
    }

    union TestSlot {
        counted: ManuallyDrop<Counted>,
        string: ManuallyDrop<String>,
    }

    struct TestSchema;

    // Tags 0, 3 and 40 hold `Counted`, tag 5 holds a `String`.
    // SAFETY: matches the keys below.
    unsafe impl LazySchema for TestSchema {
        type Slot = TestSlot;

        unsafe fn drop_slot(tag: u8, slot: *mut TestSlot) {
            // SAFETY: by the trait's contract.
            unsafe {
                match tag {
                    0 | 3 | 40 => ManuallyDrop::drop(&mut (*slot).counted),
                    5 => ManuallyDrop::drop(&mut (*slot).string),
                    _ => unreachable!(),
                }
            }
        }
    }

    macro_rules! key {
        ($name:ident, $tag:literal, $member:ident: $ty:ty) => {
            #[derive(Clone, Copy)]
            struct $name;

            // SAFETY: as declared by `TestSchema`.
            unsafe impl LazyKey<TestSchema> for $name {
                type Value = $ty;
                const TAG: u8 = $tag;

                unsafe fn member(slot: *mut TestSlot) -> *mut ManuallyDrop<$ty> {
                    // SAFETY: by the trait's contract.
                    unsafe { &raw mut (*slot).$member }
                }
            }
        };
    }

    key!(A, 0, counted: Counted);
    key!(B, 3, counted: Counted);
    key!(S, 5, string: String);
    key!(C, 40, counted: Counted);

    #[test]
    fn insert_get_remove_in_any_order() {
        let mut store = LazyStore::<TestSchema>::default();
        assert!(store.insert(B, Counted(2)).is_none());
        assert!(store.insert(C, Counted(40)).is_none());
        assert!(store.insert(A, Counted(1)).is_none());
        assert_eq!(store.insert(S, "s".to_string()), None);
        assert_eq!(store.len(), 4);
        assert_eq!(store.heap_size(), 4 * size_of::<TestSlot>());
        assert_eq!(store.get(A), Some(&Counted(1)));
        assert_eq!(store.get(B), Some(&Counted(2)));
        assert_eq!(store.get(C), Some(&Counted(40)));
        assert_eq!(store.get(S).map(String::as_str), Some("s"));

        assert_eq!(store.remove(B), Some(Counted(2)));
        assert!(!store.contains(B));
        assert_eq!(store.get(C), Some(&Counted(40)));
        store.get_mut(S).unwrap().push('!');
        assert_eq!(store.get(S).map(String::as_str), Some("s!"));
        assert_eq!(
            store.iter_slots().map(|(tag, _)| tag).collect::<Vec<_>>(),
            [0, 5, 40]
        );
    }

    #[test]
    fn insert_replaces_and_get_or_insert_with_creates_once() {
        let mut store = LazyStore::<TestSchema>::default();
        *store.get_or_insert_with(S, String::new) += "a";
        *store.get_or_insert_with(S, || unreachable!()) += "b";
        assert_eq!(store.insert(S, "c".to_string()).as_deref(), Some("ab"));
        assert_eq!(store.len(), 1);
    }

    #[test]
    fn retain_and_drop_drop_every_field_once() {
        DROPS.store(0, Ordering::Relaxed);
        let mut store = LazyStore::<TestSchema>::default();
        store.insert(A, Counted(1));
        store.insert(B, Counted(2));
        store.insert(C, Counted(3));
        store.insert(S, "s".to_string());
        store.retain(|tag, _| tag != 3);
        assert_eq!(DROPS.load(Ordering::Relaxed), 1);
        assert_eq!(store.get(A).map(|c| c.0), Some(1));
        assert_eq!(store.get(C).map(|c| c.0), Some(3));
        assert_eq!(store.len(), 3);
        drop(store);
        assert_eq!(DROPS.load(Ordering::Relaxed), 3);
    }

    #[test]
    fn try_absorb_merges_disjoint_stores_in_tag_order() {
        DROPS.store(0, Ordering::Relaxed);
        let mut store = LazyStore::<TestSchema>::default();
        store.insert(B, Counted(2));
        store.insert(C, Counted(40));
        let mut other = LazyStore::<TestSchema>::default();
        other.insert(A, Counted(1));
        other.insert(S, "s".to_string());
        assert!(store.try_absorb(other).is_ok());
        assert_eq!(DROPS.load(Ordering::Relaxed), 0);
        assert_eq!(
            store.iter_slots().map(|(tag, _)| tag).collect::<Vec<_>>(),
            [0, 3, 5, 40]
        );
        assert_eq!(store.get(A).map(|c| c.0), Some(1));
        assert_eq!(store.get(C).map(|c| c.0), Some(40));
        assert_eq!(store.get(S).map(String::as_str), Some("s"));

        // A store sharing a tag is handed back untouched.
        let mut overlapping = LazyStore::<TestSchema>::default();
        overlapping.insert(B, Counted(9));
        let overlapping = store.try_absorb(overlapping).unwrap_err();
        assert_eq!(overlapping.get(B).map(|c| c.0), Some(9));
        assert_eq!(store.get(B).map(|c| c.0), Some(2));
        drop(overlapping);
        drop(store);
        assert_eq!(DROPS.load(Ordering::Relaxed), 4);
    }

    #[test]
    fn drain_hands_over_ownership() {
        DROPS.store(0, Ordering::Relaxed);
        let mut store = LazyStore::<TestSchema>::default();
        store.insert(A, Counted(1));
        store.insert(C, Counted(3));
        let fields: Vec<_> = store.drain().collect();
        assert!(store.is_empty());
        assert_eq!(DROPS.load(Ordering::Relaxed), 0);
        for (tag, slot) in fields {
            assert!(tag == 0 || tag == 40);
            // SAFETY: tags 0 and 40 hold `Counted`.
            drop(ManuallyDrop::into_inner(unsafe { slot.counted }));
        }
        assert_eq!(DROPS.load(Ordering::Relaxed), 2);
    }
}
