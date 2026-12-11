//! A lazily built lookup of a task's hashed keyed cell dependents by cell and key.
//!
//! A task keeps its hashed keyed dependents (`cell_dependents_keyed`) in a flat, push-only
//! [`EdgeSet`](auto_hash_map::EdgeSet), which is cheap to register and to persist. Without a
//! lookup, `update_cell` scans that whole set on every keyed change, even when no task reads the
//! changed key. [`KeyedDependentsLookup`] is a transient (never persisted) copy of the set, sorted
//! by cell and key, that `update_cell` builds for a large set that stays unchanged across sparse
//! keyed changes, so later sparse changes only visit the dependents of the changed keys.
//!
//! - A keyed change uses the lookup only if [`use_lookup`] says so: the set is large and few keys
//!   changed. Other changes scan the set as before and leave the lookup as it is.
//! - The first such change since the set last changed scans it and records that
//!   ([`KeyedDependentsLookup::Scanned`]), the second builds the lookup, and later ones reuse it.
//!   So a set that changes between keyed changes (e.g. readers that switch keys) is never indexed.
//!
//! The flat set stays the source of truth. The lookup is never updated incrementally: any change to
//! `cell_dependents_keyed` drops it (see `TaskGuard::add_keyed_cell_dependent` and
//! `TaskGuard::remove_keyed_cell_dependent`), and so does evicting the task's data.

use std::fmt::{self, Debug};

use turbo_tasks::{CellId, CellKey, TaskId};

use crate::data::CellRef;

/// The number of hashed keyed dependents above which `update_cell` may use a
/// [`KeyedDependentsLookup`] for keyed changes. A smaller set is scanned in full (at most 1024
/// entries of 12 bytes), and a lookup would duplicate its entries.
pub const KEYED_DEPENDENTS_LOOKUP_THRESHOLD: usize = 1024;

/// Whether `update_cell` uses (and builds) a lookup for a change of `changed_keys()` keys of a task
/// with `entries` hashed keyed dependents. The lookup costs about `log2(entries)` steps per changed
/// key, the scan one step per entry, so it is only used when `changed_keys * ceil(log2(entries))
/// < entries`. `changed_keys` is only called for a set above
/// [`KEYED_DEPENDENTS_LOOKUP_THRESHOLD`].
///
/// With the `task_dirty_cause` feature the lookup isn't used, so a dependent's dirty cause lists
/// its keys in the order of the set, as without the lookup. That order depends on the set's
/// representation (removing from a large set turns it into a hash table, shrinking flattens it
/// again), which the lookup can't reproduce.
pub fn use_lookup(entries: usize, changed_keys: impl FnOnce() -> usize) -> bool {
    if cfg!(feature = "task_dirty_cause") || entries <= KEYED_DEPENDENTS_LOOKUP_THRESHOLD {
        return false;
    }
    let ceil_log2 = (usize::BITS - (entries - 1).leading_zeros()) as usize;
    changed_keys().saturating_mul(ceil_log2) < entries
}

/// The state of the lookup of a task's `cell_dependents_keyed`. Absent until the first keyed
/// change of the set that [`use_lookup`] accepts.
#[derive(Clone, PartialEq, Eq)]
pub enum KeyedDependentsLookup {
    /// A keyed `update_cell` that [`use_lookup`] accepted scanned the set since it last changed.
    /// The next such update builds the lookup, so sets that change between updates are never
    /// indexed.
    Scanned,
    /// The set's entries as `(cell, key, dependent task)`, sorted.
    Built(Box<[(CellId, CellKey, TaskId)]>),
}

impl KeyedDependentsLookup {
    /// Builds the lookup from the entries of a `cell_dependents_keyed` set. In an entry, the
    /// `CellRef.task` is the dependent task and `CellRef.cell` the cell of the owning task.
    pub fn build(dependents: impl Iterator<Item = (CellRef, CellKey)>) -> Self {
        let mut entries: Vec<(CellId, CellKey, TaskId)> = dependents
            .map(|(CellRef { task, cell }, key)| (cell, key, task))
            .collect();
        entries.sort_unstable();
        Self::Built(entries.into_boxed_slice())
    }

    /// The tasks that depend on `key` of `cell`, or `None` if the lookup isn't built.
    pub fn dependents(&self, cell: CellId, key: CellKey) -> Option<impl Iterator<Item = TaskId>> {
        let Self::Built(entries) = self else {
            return None;
        };
        let start = entries.partition_point(|&(c, k, _)| (c, k) < (cell, key));
        Some(
            entries[start..]
                .iter()
                .take_while(move |&&(c, k, _)| c == cell && k == key)
                .map(|&(_, _, task)| task),
        )
    }

    /// The number of entries of a built lookup, or `None` if the lookup isn't built.
    pub fn built_len(&self) -> Option<usize> {
        match self {
            Self::Scanned => None,
            Self::Built(entries) => Some(entries.len()),
        }
    }

    /// Whether the lookup is built (and not just [`Self::Scanned`]).
    pub fn is_built(&self) -> bool {
        matches!(self, Self::Built(_))
    }
}

impl Debug for KeyedDependentsLookup {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Scanned => f.write_str("Scanned"),
            // The entries duplicate `cell_dependents_keyed`, so only their number is shown.
            Self::Built(entries) => f.debug_tuple("Built").field(&entries.len()).finish(),
        }
    }
}

#[cfg(test)]
mod tests {
    use turbo_tasks::{CellId, CellKey, TaskId, ValueTypeId};

    use super::{KeyedDependentsLookup, use_lookup};
    use crate::data::CellRef;

    fn cell(index: u32) -> CellId {
        // SAFETY: the id is only compared, never resolved to a registered value type.
        CellId::new(unsafe { ValueTypeId::new_unchecked(1) }, index)
    }

    #[test]
    fn finds_exactly_the_dependents_of_a_key() {
        let task = |id: u32| TaskId::try_from(id).unwrap();
        let entries = [
            (
                CellRef {
                    task: task(3),
                    cell: cell(0),
                },
                CellKey::hash(7),
            ),
            (
                CellRef {
                    task: task(1),
                    cell: cell(0),
                },
                CellKey::hash(7),
            ),
            (
                CellRef {
                    task: task(2),
                    cell: cell(0),
                },
                CellKey::hash(8),
            ),
            (
                CellRef {
                    task: task(4),
                    cell: cell(1),
                },
                CellKey::hash(7),
            ),
        ];
        let lookup = KeyedDependentsLookup::build(entries.into_iter());
        assert!(lookup.is_built());
        let found = |c, k| {
            let mut found: Vec<_> = lookup.dependents(c, k).unwrap().collect();
            found.sort();
            found
        };
        assert_eq!(found(cell(0), CellKey::hash(7)), [task(1), task(3)]);
        assert_eq!(found(cell(0), CellKey::hash(8)), [task(2)]);
        assert_eq!(found(cell(1), CellKey::hash(7)), [task(4)]);
        assert!(found(cell(1), CellKey::hash(8)).is_empty());
        assert!(found(cell(2), CellKey::hash(7)).is_empty());
        assert!(
            KeyedDependentsLookup::Scanned
                .dependents(cell(0), CellKey::hash(7))
                .is_none()
        );
    }

    #[test]
    fn only_sparse_changes_of_large_sets_use_a_lookup() {
        if cfg!(feature = "task_dirty_cause") {
            assert!(!use_lookup(1 << 20, || 1));
            return;
        }
        assert!(
            !use_lookup(1024, || unreachable!("not called for small sets")),
            "small set"
        );
        assert!(use_lookup(1025, || 1));
        // ceil(log2(1536)) = 11
        assert!(use_lookup(1536, || 139));
        assert!(!use_lookup(1536, || 140), "dense change");
        assert!(!use_lookup(1536, || usize::MAX));
    }
}
