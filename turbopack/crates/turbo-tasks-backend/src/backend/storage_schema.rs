//! Task Storage Schema Definition
//!
//! This module defines the complete schema for task storage using the TaskStorage derive macro.
//! The schema covers all CachedDataItem variants with appropriate storage types and categories.
//!
//! # Storage Types (`storage = "..."`)
//!
//! - `direct` - For single optional values (e.g., Output, Dirty, AggregationNumber)
//! - `auto_set` - For sets of keys with unit values (e.g., Child, OutputDependency)
//! - `counter_map` - For maps with counted references (e.g., Upper, Follower, Collectible)
//! - `auto_map` - For maps with non-counter values (e.g., CellData)
//! - `auto_multimap` - For maps with set values (e.g., CellDependents)
//! - `flag` - For boolean flags stored in TaskFlags bitfield
//!
//! # Categories (`category = "..."`)
//!
//! - `data` - Frequently changed bulk data (dependencies, cell data)
//! - `meta` - Rarely changed metadata (output, aggregation, flags)
//! - `transient` - Not serialized, only exists in memory
use std::{
    hash::{BuildHasherDefault, Hash},
    sync::Arc,
};

use auto_hash_map::{EdgeGroup, EdgeSet, GroupedEdgeSet};
use parking_lot::Mutex;
use rustc_hash::FxHasher;
use turbo_tasks::{
    CellId, CellKey, SharedReference, TaskExecutionReason, TaskId, TraitTypeId, ValueTypeId,
    backend::{CellHash, TransientTaskType},
    cached_task_type::CachedTaskTypeArc,
    event::Event,
    task_storage,
};

use crate::{
    backend::{cell_data::CellData, counter_map::CounterMap},
    data::{
        ActivenessState, AggregationNumber, CellRef, CollectibleRef, CollectiblesRef, Dirtyness,
        InProgressCellState, InProgressState, KeyedDependentGroup, LeafDistance, OutputValue,
        RootType, TransientTask,
    },
};

type TinyVec<T, const MAX: usize> = auto_hash_map::TinyVec<T, 0, MAX>;
type AutoSet<K, const I: usize> = auto_hash_map::AutoSet<K, BuildHasherDefault<FxHasher>, I>;

/// Auto-map storage for key-value pairs.
///
/// See [`AutoSet`] for the meaning of `I`.
type AutoMap<K, V, const I: usize> = auto_hash_map::AutoMap<K, V, BuildHasherDefault<FxHasher>, I>;

/// The complete task storage schema.
///
/// This struct defines all storage fields for a task. The `#[task_storage]` macro
/// transforms this schema into the actual implementation:
/// - `TaskStorage` struct with inline and lazy field storage
/// - `LazyField` enum for lazy-allocated fields
/// - `TaskFlags` bitfield for boolean flags
/// - Accessor methods and traits
///
/// Fields are stored lazily in `TinyVec<LazyField>` by default for memory efficiency.
/// Fields with `inline` are stored directly on TaskStorage (for hot-path access).
///
/// Note: This struct is consumed by the macro and does not appear in the output.
#[task_storage]
struct TaskStorageSchema {
    // =========================================================================
    // INLINE FIELDS (hot path, always allocated inline)
    // =========================================================================
    /// The task's distance for prioritizing invalidation execution
    #[field(storage = "direct", category = "data", inline, default)]
    leaf_distance: LeafDistance,

    /// The task's aggregation number for the aggregation tree.
    /// Uses Default::default() semantics - a zero aggregation number means "not set".

    #[field(storage = "direct", category = "meta", inline, default)]
    aggregation_number: AggregationNumber,

    /// Tasks that depend on this task's output. Like all reverse edges, only added when the
    /// forward edge is new, so entries are pushed (`push_output_dependent`) without a lookup.

    #[field(
        storage = "auto_set",
        category = "data",
        inline,
        filter_transient,
        drop_on_completion_if_immutable,
        bincode_codec = "crate::backend::edge_codec::task_id_set"
    )]
    output_dependent: EdgeSet<TaskId, 4>,

    /// The task's output value.
    /// Filtered during serialization to skip transient outputs (referencing transient tasks).
    #[field(storage = "direct", category = "meta", inline, filter_transient)]
    pub output: Option<OutputValue>,

    /// Upper nodes in the aggregation tree (reference counted).
    #[field(
        storage = "counter_map",
        category = "meta",
        inline,
        filter_transient,
        bincode_codec = "crate::backend::edge_codec::task_id_counter_map"
    )]
    upper: CounterMap<TaskId, u32, 3>,

    // =========================================================================
    // COLLECTIBLES (meta)
    // =========================================================================
    /// Collectibles emitted by this task (reference counted).
    #[field(
        storage = "counter_map",
        category = "meta",
        filter_transient,
        shrink_on_completion
    )]
    collectibles: CounterMap<CollectibleRef, i32, 1>,

    /// Aggregated collectibles from the subgraph.
    #[field(storage = "counter_map", category = "meta", filter_transient)]
    aggregated_collectibles: CounterMap<CollectibleRef, i32, 1>,

    /// Changes of this task's contribution to its uppers' aggregated collectibles that haven't
    /// been sent to the uppers yet: while the task is dirty, these changes are netted here and
    /// sent once, together with the update that makes the task clean (see
    /// `aggregation_update::stage_outgoing_collectibles`).
    #[field(storage = "counter_map", category = "meta", filter_transient)]
    pending_collectibles: CounterMap<CollectibleRef, i32, 1>,

    /// Outdated collectibles to be cleaned up (transient).
    #[field(storage = "counter_map", category = "transient", shrink_on_completion)]
    outdated_collectibles: CounterMap<CollectibleRef, i32, 1>,

    // =========================================================================
    // STATE FIELDS (meta)
    // Note: Lazy direct fields use bare types - Vec presence provides optionality
    // =========================================================================
    /// Whether the task is dirty (needs re-execution).
    /// Absent = clean, present = dirty with the specified Dirtyness state.
    #[field(storage = "direct", category = "meta")]
    dirty: Dirtyness,

    /// Count of dirty containers in the aggregated subgraph.
    /// Absent = 0, present = actual count.
    #[field(storage = "direct", category = "meta")]
    aggregated_dirty_container_count: i32,

    /// Individual dirty containers in the aggregated subgraph.
    #[field(
        storage = "counter_map",
        category = "meta",
        filter_transient,
        bincode_codec = "crate::backend::edge_codec::task_id_counter_map"
    )]
    aggregated_dirty_containers: CounterMap<TaskId, i32, 3>,

    /// Count of clean containers in current session (transient).
    /// Absent = 0, present = actual count.
    #[field(storage = "direct", category = "transient")]
    aggregated_current_session_clean_container_count: i32,

    /// Individual clean containers in current session (transient).
    #[field(storage = "counter_map", category = "transient")]
    aggregated_current_session_clean_containers: CounterMap<TaskId, i32, 3>,

    /// Number of **persistent** parent tasks that list this task in their `children` set.
    #[field(storage = "direct", category = "meta", inline, default)]
    parent_count: u32,

    /// Number of **transient** in-session references to this task. Two sources bump it:
    /// - a **transient parent** connecting this task as a child (transient parents are never
    ///   persisted, so their edge can't count toward the durable `parent_count`), and
    /// - a **detached handle** that holds this task's `OperationVc` outside the tracked graph
    ///   (e.g. a `DetachedVc` passed to JS across the NAPI boundary), which pins it like a GC
    ///   root.
    #[field(storage = "direct", category = "transient", inline, default)]
    transient_ref_count: u32,

    /// The active count: how many active tasks (or roots) keep this task active. Inline so that
    /// tasks becoming active and inactive don't add and remove a lazy field. Holds
    /// [`ACTIVE_COUNT_SPILLED`] while the count doesn't fit, see [`ActivenessAccessors`].
    #[field(storage = "direct", category = "transient", inline, default)]
    active_count: i16,

    // =========================================================================
    // FLAGS (meta) - Boolean flags stored in TaskFlags bitfield
    // Persisted flags come first, then transient flags.
    // =========================================================================
    /// Whether the task has an invalidator.
    #[field(storage = "flag", category = "data")]
    invalidator: bool,

    /// Whether the task output is immutable (persisted).
    #[field(storage = "flag", category = "data")]
    immutable: bool,

    /// Whether an optimization of the aggregation number for this task is pending.
    /// Set when an `OptimizeJob` for this task is dropped without being processed (because
    /// the in-memory `optimize_queue` was at capacity, or the `AggregationUpdateQueue` ran
    /// out of its optimization budget). Cleared by `optimize_task` when it actually runs.
    /// Persisted so that a dropped optimization is recovered after restart.
    #[field(storage = "flag", category = "meta")]
    optimization_pending: bool,

    /// Whether clean in current session (transient flag).
    #[field(storage = "flag", category = "transient")]
    current_session_clean: bool,

    // =========================================================================
    // INTERNAL STATE FLAGS (transient) - Replaces InnerStorageState
    // These flags track internal state for persistence and snapshotting.
    // =========================================================================
    /// Whether meta data has been restored from persistent storage.
    #[field(storage = "flag", category = "transient")]
    meta_restored: bool,

    /// Whether data has been restored from persistent storage.
    #[field(storage = "flag", category = "transient")]
    data_restored: bool,

    /// Whether meta data restoration is currently in progress by another thread.
    #[field(storage = "flag", category = "transient")]
    meta_restoring: bool,

    /// Whether data restoration is currently in progress by another thread.
    #[field(storage = "flag", category = "transient")]
    data_restoring: bool,

    /// Whether meta has unpersisted modifications. Set by every persistable meta modification and
    /// cleared when a snapshot captures the task.
    #[field(storage = "flag", category = "transient")]
    meta_modified: bool,

    /// Whether data has unpersisted modifications. Set by every persistable data modification and
    /// cleared when a snapshot captures the task.
    #[field(storage = "flag", category = "transient")]
    data_modified: bool,

    /// Whether meta was captured by the in-progress snapshot and has not been persisted (encoded)
    /// yet.
    #[field(storage = "flag", category = "transient")]
    meta_snapshot_pending: bool,

    /// Whether data was captured by the in-progress snapshot and has not been persisted (encoded)
    /// yet.
    #[field(storage = "flag", category = "transient")]
    data_snapshot_pending: bool,

    /// Whether dependencies have been prefetched.
    #[field(storage = "flag", category = "transient")]
    prefetched: bool,

    /// Whether this task has allocated a State (has interior mutability).
    /// Only set when `verify_determinism`` feature is enabled.
    /// Used to skip determinism checks for stateful tasks.
    #[field(storage = "flag", category = "transient")]
    stateful: bool,

    /// Whether this task is new and needs its type persisted to the task cache.
    /// Set when task is created, cleared after persisting.
    #[field(storage = "flag", category = "transient")]
    pub new_task: bool,

    /// GC soft-deletion marker. Set by the garbage collector when a task is marked for deletion.
    /// `meta` simply to ensure that setting/clearing it tracks a modification.
    #[field(storage = "flag", category = "meta")]
    deleted: bool,

    // =========================================================================
    // CHILDREN & AGGREGATION (meta)
    // =========================================================================
    /// Child tasks of this task.
    #[field(
        storage = "auto_set",
        category = "meta",
        filter_transient,
        shrink_on_completion,
        bincode_codec = "crate::backend::edge_codec::task_id_set"
    )]
    children: EdgeSet<TaskId, 6>,

    /// Follower nodes in the aggregation tree (reference counted).
    ///
    /// Signed: a negative count is "debt", recorded when the removal of a follower edge overtakes
    /// its addition. Only counts `> 0` are real edges. See the module docs of
    /// `operation::aggregation_update` for details.
    #[field(
        storage = "counter_map",
        category = "meta",
        filter_transient,
        bincode_codec = "crate::backend::edge_codec::task_id_counter_map"
    )]
    followers: CounterMap<TaskId, i32, 3>,

    // =========================================================================
    // DEPENDENCIES (data)
    // =========================================================================
    #[field(
        storage = "auto_set",
        category = "data",
        filter_transient,
        shrink_on_completion,
        drop_on_completion_if_immutable,
        bincode_codec = "crate::backend::edge_codec::task_id_set"
    )]
    output_dependencies: EdgeSet<TaskId, 6>,

    /// Cells this task depends on as a whole (keyless). The common case; kept separate from
    /// `cell_dependencies_keyed` so it stores a bare `CellRef` instead of a `(CellRef, CellKey)`
    /// pair.
    #[field(
        storage = "auto_set",
        category = "data",
        filter_transient,
        shrink_on_completion,
        drop_on_completion_if_immutable,
        bincode_codec = "crate::backend::edge_codec::cell_ref_set"
    )]
    cell_dependencies: EdgeSet<CellRef, 3>,

    /// Cells this task depends on with a `CellKey`. Rare.
    /// - `CellKeyKind::Hash`: narrowed to a hashed sub-value, only invalidated when it changes.
    /// - `CellKeyKind::Provisional`: a temporary dependency on the whole cell made by a
    ///   `Vc::keyed_reader()` or `Vc::lazy_reader()` read that hasn't been refined yet, identified
    ///   by the `keyed_reader()` / `lazy_reader()` call counter of the execution. Invalidated like
    ///   `cell_dependencies`. Short-lived: the `KeyedReadRef` refines it to `CellKeyKind::Hash`
    ///   entries when dropped, an unaccessed `LazyReadRef` removes it when dropped, and any
    ///   remaining ones are converted to `cell_dependencies` when the execution completes.
    #[field(
        storage = "auto_set",
        category = "data",
        filter_transient,
        shrink_on_completion,
        drop_on_completion_if_immutable,
        bincode_codec = "crate::backend::edge_codec::keyed_cell_ref_set"
    )]
    cell_dependencies_keyed: EdgeSet<(CellRef, CellKey), 1>,

    /// Collectibles this task depends on.
    #[field(
        storage = "auto_set",
        category = "data",
        filter_transient,
        shrink_on_completion,
        drop_on_completion_if_immutable
    )]
    collectibles_dependencies: EdgeSet<CollectiblesRef, 3>,

    /// Outdated output dependencies to be cleaned up (transient).
    #[field(storage = "auto_set", category = "transient", drop_on_completion)]
    outdated_output_dependencies: AutoSet<TaskId, 6>,

    /// Outdated keyless cell dependencies to be cleaned up (transient).
    #[field(storage = "auto_set", category = "transient", drop_on_completion)]
    outdated_cell_dependencies: AutoSet<CellRef, 3>,

    /// Outdated cell dependencies with a `CellKey` to be cleaned up (transient).
    #[field(storage = "auto_set", category = "transient", drop_on_completion)]
    outdated_cell_dependencies_keyed: AutoSet<(CellRef, CellKey), 1>,

    /// Outdated collectibles dependencies to be cleaned up (transient).
    #[field(storage = "auto_set", category = "transient", drop_on_completion)]
    outdated_collectibles_dependencies: AutoSet<CollectiblesRef, 3>,

    // =========================================================================
    // DEPENDENTS - Tasks that depend on this task's cells
    // =========================================================================
    /// Tasks that depend on this task's cells as a whole (keyless). Reverse of
    /// `cell_dependencies`. In a `cell_dependents` entry the `CellRef.task` field holds the
    /// DEPENDENT task's id and `CellRef.cell` is this task's cell (see `CellDependency` docs).
    /// Entries are pushed, see `output_dependent`.
    #[field(
        storage = "auto_set",
        category = "data",
        filter_transient,
        drop_on_completion_if_immutable,
        bincode_codec = "crate::backend::edge_codec::cell_ref_set"
    )]
    cell_dependents: EdgeSet<CellRef, 3>,

    /// Tasks that depend on this task's cells with a `CellKeyKind::Hash` key, only invalidated
    /// when that sub-value changes. Reverse of `cell_dependencies_keyed`, together with
    /// `cell_dependents_provisional`. Only grows until the edges become outdated, so it stays a
    /// flat array even for widely read cells. The second sparse keyed change of a large set
    /// without a change of the set in between (see `update_cell` and
    /// `cell_dependents_keyed_scanned`) groups it by cell and key ([`KeyedDependentGroup`]), to
    /// visit only the dependents of the changed keys. It stays grouped until it is shrunk
    /// (flattened).
    #[field(
        storage = "auto_set",
        category = "data",
        filter_transient,
        drop_on_completion_if_immutable,
        bincode_codec = "crate::backend::edge_codec::keyed_cell_ref_set"
    )]
    cell_dependents_keyed: GroupedEdgeSet<(CellRef, CellKey), KeyedDependentGroup, 1>,

    /// Present (`true`) when a sparse keyed `update_cell` scanned the flat or hashed
    /// `cell_dependents_keyed` since the set last changed (transient). The next such update groups
    /// the set (see `update_cell`), so a set that changes between keyed changes is never grouped.
    /// Removed whenever `cell_dependents_keyed` changes or the task's data is evicted. (A lazy
    /// field rather than a flag: the flags are full.)
    #[field(storage = "direct", category = "transient")]
    pub cell_dependents_keyed_scanned: bool,

    /// Tasks that depend on this task's cells with a `CellKeyKind::Provisional` key, invalidated
    /// like `cell_dependents`. These are removed again soon, when the reader's `KeyedReadRef` or
    /// `LazyReadRef` is dropped or its execution completes, so they are kept apart from
    /// `cell_dependents_keyed` in a small hash set.
    #[field(
        storage = "auto_set",
        category = "data",
        filter_transient,
        drop_on_completion_if_immutable
    )]
    cell_dependents_provisional: AutoSet<(CellRef, CellKey), 1>,

    /// Tasks that depend on collectibles of a specific type from this task: the reverse of
    /// `collectibles_dependencies`. Only added when the reader's forward edge is new, so entries
    /// are pushed (`push_collectibles_dependents`) without a lookup.
    #[field(storage = "auto_set", category = "meta", filter_transient)]
    collectibles_dependents: EdgeSet<(TraitTypeId, TaskId), 3>,

    #[field(
        storage = "auto_map",
        category = "data",
        shrink_on_completion,
        custom_drop_partial,
        custom_mutators,
        as_type = "AutoMap<CellId, SharedReference, 1>"
    )]
    cell_data: CellData,

    /// Hash of transient cell data, persisted for hash-based change detection when
    /// transient data has been evicted from memory.
    ///
    /// Stored as `[u8; 16]` (little-endian bytes of a u128) rather than `u128` to keep
    /// the 1-byte alignment out of the `AutoMap` and therefore out of the `LazyField`
    /// enum; a bare `u128` would grow the enum from 56 to 64 bytes due to its 16-byte
    /// alignment requirement.
    #[field(storage = "auto_map", category = "data", shrink_on_completion)]
    cell_data_hash: AutoMap<CellId, CellHash, 1>,

    /// Maximum cell index per cell type.
    #[field(storage = "auto_map", category = "data", shrink_on_completion)]
    cell_type_max_index: AutoMap<ValueTypeId, u32, 3>,

    // =========================================================================
    // TRANSIENT EXECUTION STATE (transient)
    // =========================================================================
    /// The rarely needed part of the task's activeness (root, active-until-clean, the clean
    /// event, a spilled active count), see [`ActivenessAccessors`] (transient).
    #[field(storage = "direct", category = "transient")]
    activeness_state: ActivenessState,

    /// In-progress execution state (transient).
    #[field(storage = "direct", category = "transient")]
    in_progress: InProgressState,

    /// In-progress cell state for cells being computed (transient).
    #[field(storage = "auto_map", category = "transient", shrink_on_completion)]
    in_progress_cells: AutoMap<CellId, InProgressCellState, 1>,

    #[field(storage = "direct", category = "data", inline)]
    pub persistent_task_type: Option<CachedTaskTypeArc>,

    #[field(storage = "direct", category = "transient")]
    pub transient_task_type: Arc<TransientTask>,
}

// =============================================================================
// TaskFlags helper methods (for InnerStorageState compatibility)
// =============================================================================

use crate::backend::{TaskDataCategory, storage::SpecificTaskDataCategory};

impl TaskFlags {
    /// Set restored flags based on category
    pub fn set_restored(&mut self, category: TaskDataCategory) {
        match category {
            TaskDataCategory::Meta => {
                self.set_meta_restored(true);
            }
            TaskDataCategory::Data => {
                self.set_data_restored(true);
            }
            TaskDataCategory::All => {
                self.set_meta_restored(true);
                self.set_data_restored(true);
            }
        }
    }

    /// Check if category is restored
    pub fn is_restored(&self, category: TaskDataCategory) -> bool {
        match category {
            TaskDataCategory::Meta => self.meta_restored(),
            TaskDataCategory::Data => self.data_restored(),
            TaskDataCategory::All => self.meta_restored() && self.data_restored(),
        }
    }

    /// Set or clear the restoring bits for the given category
    pub fn set_restoring(&mut self, category: TaskDataCategory, value: bool) {
        match category {
            TaskDataCategory::Meta => {
                self.set_meta_restoring(value);
            }
            TaskDataCategory::Data => {
                self.set_data_restoring(value);
            }
            TaskDataCategory::All => {
                self.set_meta_restoring(value);
                self.set_data_restoring(value);
            }
        }
    }

    /// Check if the in-progress snapshot captured any category of this task that it has not
    /// persisted yet.
    pub fn any_snapshot_pending(&self) -> bool {
        self.meta_snapshot_pending() || self.data_snapshot_pending()
    }

    /// Check if any modified flag is set
    pub fn any_modified(&self) -> bool {
        self.meta_modified() || self.data_modified()
    }

    /// Check if the specified category is modified
    pub fn is_modified(&self, category: SpecificTaskDataCategory) -> bool {
        match category {
            SpecificTaskDataCategory::Meta => self.meta_modified(),
            SpecificTaskDataCategory::Data => self.data_modified(),
        }
    }

    /// Set the modified flag for the specified category
    pub fn set_modified(&mut self, category: SpecificTaskDataCategory, value: bool) {
        match category {
            SpecificTaskDataCategory::Meta => self.set_meta_modified(value),
            SpecificTaskDataCategory::Data => self.set_data_modified(value),
        }
    }
}

// =============================================================================
// Eviction
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum UnevictableReason {
    // Either in progress or soon to be inprogress
    InProgress,
    /// Modified flags are set, or data/meta has not been restored yet.
    Modified,
    /// GC deleted the task but its tombstone has not been persisted yet, e.g. because the GC pass
    /// was interrupted and abandoned its snapshot.
    MarkedForDeletion,
    /// The task is transient
    Transient,
    // Keep `NothingToEvict` last: `COUNT` is derived from its discriminant.
    NothingToEvict,
}

impl UnevictableReason {
    /// All variants in discriminant order. Keep this in sync when adding variants —
    /// iteration and indexing rely on it covering every case.
    pub const ALL: [UnevictableReason; Self::COUNT] = [
        UnevictableReason::InProgress,
        UnevictableReason::Modified,
        UnevictableReason::MarkedForDeletion,
        UnevictableReason::Transient,
        UnevictableReason::NothingToEvict,
    ];

    /// Number of variants. Derived from the last variant's discriminant, so adding a
    /// new variant before `NothingToEvict` stays correct automatically.
    pub const COUNT: usize = (UnevictableReason::NothingToEvict as usize) + 1;

    #[inline]
    pub const fn index(self) -> usize {
        self as usize
    }

    /// Stable name used as a tracing span field. Matches the snake_case convention
    /// of the other span fields in `evict_after_snapshot`.
    pub const fn span_name(self) -> &'static str {
        match self {
            UnevictableReason::InProgress => "skipped_in_progress",
            UnevictableReason::Modified => "skipped_modified",
            UnevictableReason::MarkedForDeletion => "skipped_marked_for_deletion",
            UnevictableReason::Transient => "skipped_transient",
            UnevictableReason::NothingToEvict => "skipped_nothing_to_evict",
        }
    }
}

/// Eviction level for a task after a snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValueEvictability {
    /// Task cannot be evicted.
    Unevictable(UnevictableReason),
    Evictable {
        meta: bool,
        data: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyEvictability {
    Evictable,
    /// The task was already removed from `task_cache` in a prior eviction cycle.
    AlreadyEvicted,
    /// This means the task is new, so we cannot evict it
    Unevictable,
}

impl TaskStorage {
    /// Whether the task is executing (or about to).
    pub(crate) fn is_in_progress(&self) -> bool {
        self.get_in_progress().is_some()
    }

    /// Determine the evictability level of this task based on its flags.
    ///
    /// This checks only the flags on the TaskStorage itself. The caller
    /// must additionally check that the task is not transient (via TaskId).
    pub fn evictability(&self) -> (KeyEvictability, ValueEvictability) {
        let flags = &self.flags;

        // === Absolute blockers ===
        if flags.new_task() {
            return (
                KeyEvictability::Unevictable,
                ValueEvictability::Unevictable(UnevictableReason::Modified),
            );
        }
        let key_evictability = match &self.persistent_task_type {
            None => KeyEvictability::Unevictable,
            // strong_count == 1: only this TaskStorage holds this Arc, so no task_cache entry
            // references it. It must have been already evicted on a prior cycle.
            Some(arc) if arc.count() == 1 => KeyEvictability::AlreadyEvicted,
            Some(_) => KeyEvictability::Evictable,
        };
        // All these flags imply that the task is currently being used in some way
        // either literally executing, or about to
        if self.get_in_progress().is_some()
            || self.is_active()
            // Without these checks we could corrupt racing reads.
            // Basically if a task restores ALL but data is already restored, then it will set meta_restoring, so it would break semantics to clear data_restored while that is happening.  We could fix it by adding a loop to the restoring threads but it is just much simpler to back off in this case.
            || flags.meta_restoring()
            || flags.data_restoring()
        {
            return (
                key_evictability,
                ValueEvictability::Unevictable(UnevictableReason::InProgress),
            );
        }
        debug_assert!(
            self.get_transient_task_type().is_none(),
            "only transient tasks can have transient_task_types so it cannot be set here"
        );

        // This is common after a round of eviction we end up with tasks with only transient state
        // There is no need to search for it, we can just assume any task in this state is preserved
        // for some reason.  NOTE: new tasks have the restored flags set as part of construction so
        // the only way for a task to end up in this situation is through eviction
        if !flags.data_restored() && !flags.meta_restored() {
            return (
                key_evictability,
                ValueEvictability::Unevictable(UnevictableReason::NothingToEvict),
            );
        }

        // === Data evictability (independent) ===
        // Data can be dropped if it's been restored from disk and hasn't been
        // modified.
        let data_evictable =
            flags.data_restored() && !flags.data_modified() && !flags.data_snapshot_pending();

        // === Meta evictability (independent) ===
        // Same semantics as data: flag checks only.
        let meta_evictable =
            flags.meta_restored() && !flags.meta_modified() && !flags.meta_snapshot_pending();

        // === Combined decision ===
        (
            key_evictability,
            if !data_evictable && !meta_evictable {
                ValueEvictability::Unevictable(UnevictableReason::Modified)
            } else {
                ValueEvictability::Evictable {
                    meta: meta_evictable,
                    data: data_evictable,
                }
            },
        )
    }
}

// =============================================================================
// TaskStorage helper methods
// =============================================================================

impl TaskStorage {
    /// Find a lazy field by predicate (immutable).
    ///
    /// The `extract` closure should return `Some(&T)` for the matching variant,
    /// or `None` for non-matching variants.
    fn find_lazy<T>(&self, extract: impl Fn(&LazyField) -> Option<&T>) -> Option<&T> {
        self.lazy.iter().find_map(extract)
    }

    /// Find a lazy field by predicate (mutable).
    ///
    /// The `extract` closure should return `Some(&mut T)` for the matching variant,
    /// or `None` for non-matching variants.
    fn find_lazy_mut<T>(
        &mut self,
        extract: impl Fn(&mut LazyField) -> Option<&mut T>,
    ) -> Option<&mut T> {
        self.lazy.iter_mut().find_map(extract)
    }

    /// Find and extract a lazy field, returning its index and a reference to the inner value.
    ///
    /// Combines index lookup and extraction into a single scan. The returned index
    /// can be used with `lazy_at_mut` for subsequent mutation without re-scanning.
    fn find_lazy_ref<T>(&self, extract: impl Fn(&LazyField) -> Option<&T>) -> Option<(usize, &T)> {
        self.lazy
            .iter()
            .enumerate()
            .find_map(|(idx, field)| extract(field).map(|val| (idx, val)))
    }

    /// Access a lazy field by index (mutable), extracting the inner value.
    ///
    /// # Panics
    /// Panics if `idx` is out of bounds or the extractor returns `None`.
    fn lazy_at_mut<T>(
        &mut self,
        idx: usize,
        extract: impl FnOnce(&mut LazyField) -> Option<&mut T>,
    ) -> &mut T {
        extract(&mut self.lazy[idx]).unwrap()
    }

    /// Take a lazy field by known index, removing it from the Vec via swap_remove.
    ///
    /// # Panics
    /// Panics if `idx` is out of bounds.
    fn lazy_take_at<T>(&mut self, idx: usize, extract: impl FnOnce(LazyField) -> T) -> T {
        extract(self.remove_lazy_at(idx))
    }

    /// Removes the lazy field at `idx` via swap_remove.
    ///
    /// Fields are removed from finished tasks (e.g. `dirty` once a task is clean) long after
    /// `cleanup_after_execution` last shrank the Vec, so shrink it once it is mostly empty. Not on
    /// every removal: a slightly smaller `realloc` keeps the block in place and releases nothing,
    /// but costs a call each time a field comes and goes.
    fn remove_lazy_at(&mut self, idx: usize) -> LazyField {
        let field = self.lazy.swap_remove(idx);
        self.lazy.shrink_amortized();
        field
    }

    /// The index of the lazy field matched by `matches`, creating it with `create` if absent.
    fn get_or_create_lazy_index(
        &mut self,
        matches: impl Fn(&LazyField) -> bool,
        create: impl FnOnce() -> LazyField,
    ) -> usize {
        if let Some(idx) = self.lazy.iter().position(matches) {
            idx
        } else {
            self.lazy.push_exact(create());
            self.lazy.len() - 1
        }
    }

    /// Get or create a lazy field, returning a mutable reference.
    ///
    /// Uses a single `extract` closure that serves as both the matcher (by returning Some/None)
    /// and the value extractor. The closure is first used to find the field position,
    /// then to extract the mutable reference.
    ///
    /// # Example
    /// ```ignore
    /// let deps = storage.get_or_create_lazy(
    ///     |f| matches!(f, LazyField::OutputDependencies(_)),
    ///     |f| match f {
    ///         LazyField::OutputDependencies(v) => v,
    ///         _ => unreachable!(),
    ///     },
    ///     || LazyField::OutputDependencies(Default::default()),
    /// );
    /// ```
    fn get_or_create_lazy<T>(
        &mut self,
        matches: impl Fn(&LazyField) -> bool,
        extract: impl for<'a> FnOnce(&'a mut LazyField) -> &'a mut T,
        create: impl FnOnce() -> LazyField,
    ) -> &mut T {
        let idx = self.get_or_create_lazy_index(matches, create);
        extract(&mut self.lazy[idx])
    }

    /// Take a lazy field by predicate, removing it from the Vec.
    ///
    /// Uses a `matches` predicate to find the field index, then `extract` to
    /// unwrap the value from the removed field.
    ///
    /// Returns `None` if no matching field exists.
    fn take_lazy<T>(
        &mut self,
        matches: impl Fn(&LazyField) -> bool,
        extract: impl FnOnce(LazyField) -> T,
    ) -> Option<T> {
        let idx = self.lazy.iter().position(matches)?;
        Some(extract(self.remove_lazy_at(idx)))
    }

    /// Set a lazy field value, replacing any existing value.
    ///
    /// Uses a `matches` predicate to find an existing field. If found, replaces it
    /// in place and extracts the old value. Otherwise pushes the new value.
    ///
    /// Returns the old value if one existed.
    fn set_lazy<T>(
        &mut self,
        matches: impl Fn(&LazyField) -> bool,
        extract: impl FnOnce(LazyField) -> T,
        new_value: LazyField,
    ) -> Option<T> {
        if let Some(idx) = self.lazy.iter().position(matches) {
            let old = std::mem::replace(&mut self.lazy[idx], new_value);
            Some(extract(old))
        } else {
            self.lazy.push_exact(new_value);
            None
        }
    }

    /// Encode fields for the specified category
    pub fn encode(
        &self,
        category: SpecificTaskDataCategory,
        encoder: &mut turbo_bincode::TurboBincodeEncoder<'_>,
    ) -> Result<(), bincode::error::EncodeError> {
        match category {
            SpecificTaskDataCategory::Meta => self.encode_meta(encoder),
            SpecificTaskDataCategory::Data => self.encode_data(encoder),
        }
    }

    /// Decode fields for the specified category
    pub fn decode<D: bincode::de::Decoder>(
        &mut self,
        category: SpecificTaskDataCategory,
        decoder: &mut D,
    ) -> Result<(), bincode::error::DecodeError> {
        match category {
            SpecificTaskDataCategory::Meta => self.decode_meta(decoder),
            SpecificTaskDataCategory::Data => self.decode_data(decoder),
        }
    }

    /// Initialize a transient task with the given root type and activeness tracking.
    ///
    /// This sets up the activeness state for root/once tasks.
    /// Called when creating transient tasks via `create_transient_task`.
    pub fn init_transient_task(
        &mut self,
        task_id: TaskId,
        task_type: TransientTaskType,
        should_track_activeness: bool,
    ) {
        // Mark as fully restored since transient tasks don't need restoration from disk,
        // and as new since this task was just created.
        self.flags.set_restored(TaskDataCategory::All);

        // This is a root (or once) task. These tasks use the max aggregation number.
        self.aggregation_number = AggregationNumber {
            base: u32::MAX,
            distance: 0,
            effective: u32::MAX,
        };
        let root_type = match task_type {
            TransientTaskType::Root(_) => RootType::RootTask,
            TransientTaskType::Once(_) => RootType::OnceTask,
        };
        if should_track_activeness {
            let activeness = ActivenessState::new_root(root_type, task_id);
            self.lazy.push_exact(LazyField::ActivenessState(activeness));
        }

        // Set the task as scheduled so it can be executed
        let done_event = Event::new(move || {
            move || match root_type {
                RootType::RootTask => "Root Task".to_string(),
                RootType::OnceTask => "Once Task".to_string(),
            }
        });
        self.set_transient_task_type(Arc::new(match task_type {
            TransientTaskType::Root(f) => TransientTask::Root(f),
            TransientTaskType::Once(f) => TransientTask::Once(Mutex::new(Some(f))),
        }));
        self.set_in_progress(InProgressState::Scheduled {
            done_event,
            reason: TaskExecutionReason::Root,
        });
    }

    /// Captures the aggregation edges of this task for verification of the aggregation graph.
    /// Returns `None` when metadata is not restored. Edgeless resident tasks must be included:
    /// another task can reference them, and placement verification needs both aggregation numbers.
    #[cfg(any(test, feature = "verify_aggregation_graph"))]
    pub fn aggregation_edges_for_verification(
        &self,
        task_id: TaskId,
    ) -> Option<crate::backend::operation::TaskAggregationEdges> {
        if !self.flags.is_restored(TaskDataCategory::Meta) {
            return None;
        }
        let upper: Vec<_> = self.upper().iter().map(|(&id, &c)| (id, c)).collect();
        let followers: Vec<_> = self
            .followers()
            .into_iter()
            .flat_map(|f| f.iter().map(|(&id, &c)| (id, c)))
            .collect();
        Some(crate::backend::operation::TaskAggregationEdges {
            task_id,
            aggregation_number: self.get_aggregation_number().map_or(0, |a| a.effective),
            upper,
            followers,
        })
    }

    /// Returns counts for aggregation tree and collectibles fields.
    /// Used for cache size statistics.
    #[cfg(feature = "print_cache_item_size")]
    pub fn meta_counts(&self) -> MetaCounts {
        MetaCounts {
            upper: self.upper().len(),
            collectibles: self.collectibles().map_or(0, |c| c.len()),
            aggregated_collectibles: self.aggregated_collectibles().map_or(0, |c| c.len()),
            children: self.children().map_or(0, |c| c.len()),
            followers: self.followers().map_or(0, |c| c.len()),
            collectibles_dependents: self.collectibles_dependents().map_or(0, |c| c.len()),
            aggregated_dirty_containers: self.aggregated_dirty_containers().map_or(0, |c| c.len()),
        }
    }

    /// The number of persistent parents referencing this task (0 when the field is absent).
    pub fn gc_parent_count(&self) -> u32 {
        self.get_parent_count().copied().unwrap_or(0)
    }

    /// The number of transient (session-only) references to this task (0 when absent). See the
    /// `transient_ref_count` field for what counts as one.
    pub fn gc_transient_ref_count(&self) -> u32 {
        self.get_transient_ref_count().copied().unwrap_or(0)
    }

    /// Whether the task is active: a non-zero active count, or an `activeness_state`. Both are
    /// needed: a root task or one kept active until clean has a state while its count can be `0`
    /// (the count only lives in the state, as [`ACTIVE_COUNT_SPILLED`], when it doesn't fit the
    /// inline `i16`).
    pub(crate) fn is_active(&self) -> bool {
        self.get_active_count().is_some_and(|&count| count != 0)
            || self.get_activeness_state().is_some()
    }

    /// Pins a newly initialized task until its construction operation connects it to the graph.
    pub fn gc_pin_for_construction(&mut self) {
        debug_assert_eq!(self.gc_transient_ref_count(), 0);
        self.set_transient_ref_count(1);
    }

    /// Whether a GC pass can collect this task: nothing references it, via parents, transient
    /// pins, or aggregation edges.
    ///
    /// Only reads `Meta`, so the shard scan and the under-guard recheck get the same answer -- it
    /// is exact in both, not a pre-filter.
    ///
    /// The `Data`-category dependent sets are deliberately not consulted:
    ///
    /// - `cell_dependents` / `cell_dependents_keyed` / `cell_dependents_provisional` are redundant
    ///   with ancestry. A cell dependent is either a child, whose child edge already orders the
    ///   teardown, or a sibling reached by passing a `ResolvedVc` laterally, which needs a common
    ///   ancestor that collects both in the same pass. Counting them deadlocked the caller/callee
    ///   cycle `NftJsonAsset::content` -> `all_assets_from_entries_filtered`, whose tasks could
    ///   then never be collected.
    /// - `output_dependent` is redundant with `parent_count`. It records a read of a task's
    ///   *output*, which is the `OperationVc` representation, and those reads go through
    ///   `connect()` -- so the reader is already a child. (A `ResolvedVc` read, the one that
    ///   travels laterally as an argument, lands in `cell_dependents` instead.)
    ///
    /// Removing the cell sets exposed a race in the GC cascade -- rebalancing running while other
    /// workers were still collecting -- which `gc_collect` now avoids by deferring all rebalance
    /// work until the parallel phase is quiescent.
    pub fn gc_collectible(&self) -> bool {
        self.gc_unreferenced(ReferenceScope::All)
    }

    /// Whether nothing in `scope` refers to this task.
    fn gc_unreferenced(&self, scope: ReferenceScope) -> bool {
        // None of the predicates below are correct without this.
        if !self.flags.is_restored(TaskDataCategory::Meta)
            // Already collected this session (soft-deleted, awaiting tombstone + hard-delete):
            // don't re-select it, or a second pass would collect it again while it is still
            // resident.
            || self.flags.deleted()
            || self.gc_parent_count() != 0
        {
            return false;
        }
        match scope {
            ReferenceScope::All => {
                // It is rare for an upper to be present when the ref counts are 0, but it happens
                // transiently during a concurrent GC pass as uppers move around in the cascade.
                self.upper().is_empty()
                    // It would be rare for a collectibles dependent to be the only thing holding a
                    // task, but the invalidation that disconnected the task may not have bubbled
                    // all the way up yet.
                    && self.collectibles_dependents().is_none_or(|d| d.is_empty())
                    && self.gc_transient_ref_count() == 0
                    && self.get_in_progress().is_none()
                    && !self.is_active()
            }
            // Same two edge sets, minus the entries that die with the session. The pins above are
            // skipped entirely: they are `category = "transient"` and never reach disk.
            ReferenceScope::Persistent => {
                self.upper().iter().all(|(u, _)| u.is_transient())
                    && self
                        .collectibles_dependents()
                        .is_none_or(|d| d.iter().all(|(_, t)| t.is_transient()))
            }
        }
    }

    /// Whether this task is a GC **root**: nothing *persistent* refers to it, so only this session
    /// is keeping it alive -- a `transient_ref` pin, an in-progress execution, activeness, or an
    /// `upper` / collectibles edge from a transient task.
    pub fn gc_is_root(&self) -> bool {
        self.gc_unreferenced(ReferenceScope::Persistent) && !self.gc_collectible()
    }
}

/// Which references [`TaskStorage::gc_unreferenced`] counts.
///
/// A task can be held by references that outlive the session and by references that do not -- the
/// transient entries of `upper` / `collectibles_dependents`, and the `transient_ref_count`,
/// `in_progress` and `activeness` pins. The two GC predicates care about different subsets:
/// collectibility about everything currently holding the task, rootness about only what would
/// survive a restart.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ReferenceScope {
    /// Every referrer, transient ones included.
    All,
    /// Only referrers that outlive the session.
    Persistent,
}

/// Counts for aggregation tree and collectibles fields.
#[cfg(feature = "print_cache_item_size")]
#[derive(Default)]
pub struct MetaCounts {
    pub upper: usize,
    pub collectibles: usize,
    pub aggregated_collectibles: usize,
    pub children: usize,
    pub followers: usize,
    pub collectibles_dependents: usize,
    pub aggregated_dirty_containers: usize,
}

// Support serialization filtering for CellDependents and CollectibleDependents

trait IsTransient {
    fn is_transient(&self) -> bool;
}

impl IsTransient for TaskId {
    fn is_transient(&self) -> bool {
        TaskId::is_transient(self)
    }
}

impl IsTransient for CollectibleRef {
    fn is_transient(&self) -> bool {
        CollectibleRef::is_transient(self)
    }
}
impl IsTransient for CollectiblesRef {
    fn is_transient(&self) -> bool {
        CollectiblesRef::is_transient(self)
    }
}
impl IsTransient for OutputValue {
    fn is_transient(&self) -> bool {
        OutputValue::is_transient(self)
    }
}
impl IsTransient for (TraitTypeId, TaskId) {
    fn is_transient(&self) -> bool {
        self.1.is_transient()
    }
}
impl IsTransient for CellRef {
    fn is_transient(&self) -> bool {
        CellRef::is_transient(self)
    }
}
impl IsTransient for (CellRef, CellKey) {
    fn is_transient(&self) -> bool {
        self.0.is_transient()
    }
}

/// Defines a strategy for merging data from disk into this storage item.
///
/// For most types this is a trivial `extend` call
pub(crate) trait MergeRestore {
    type Item;
    fn merge_restore(&mut self, items: impl IntoIterator<Item = Self::Item>);
}

impl<K, V, const I: usize> MergeRestore for CounterMap<K, V, I>
where
    K: Eq + Hash,
{
    type Item = (K, V);
    fn merge_restore(&mut self, items: impl IntoIterator<Item = Self::Item>) {
        self.extend(items)
    }
}
impl<V, const I: usize> MergeRestore for AutoSet<V, I>
where
    V: Eq + Hash,
{
    type Item = V;
    fn merge_restore(&mut self, items: impl IntoIterator<Item = Self::Item>) {
        self.extend(items)
    }
}
impl<V: Copy + Eq + Hash, const I: usize> MergeRestore for EdgeSet<V, I> {
    type Item = V;
    fn merge_restore(&mut self, items: impl IntoIterator<Item = Self::Item>) {
        // The transient residue and the restored persistent entries are disjoint, so append them
        // without looking them up (or inflating the set).
        for item in items {
            self.push(item);
        }
        self.shrink_to_fit();
    }
}
impl<V: Copy + Eq + Hash, G: EdgeGroup<V>, const I: usize> MergeRestore
    for GroupedEdgeSet<V, G, I>
{
    type Item = V;
    fn merge_restore(&mut self, items: impl IntoIterator<Item = Self::Item>) {
        // The transient residue and the restored persistent entries are disjoint, so append them
        // without looking them up (or inflating the set).
        for item in items {
            self.push(item);
        }
        self.shrink_to_fit();
    }
}

/// Outcome of a `drop_partial` call: did residue (transient entries that
/// can't be reconstructed from disk) survive the drop?
#[must_use]
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum DropPartialOutcome {
    /// Field is fully empty after the drop
    Empty,
    /// Transient entries remain — they cannot be reconstructed from disk
    /// and must be preserved through the eviction
    HasResidue,
}

/// [`TaskStorage::active_count`] value meaning the count is in
/// [`ActivenessState::spilled_active_count`].
pub(crate) const ACTIVE_COUNT_SPILLED: i16 = i16::MIN;

/// A task's activeness: the inline `i16` active count, plus the rarely needed
/// [`ActivenessState`] in the lazy `activeness_state` field (only for roots, tasks kept active
/// until clean, and counts that don't fit the `i16`). A task is active when either is present.
pub(crate) trait ActivenessAccessors: TaskStorageAccessors {
    /// Whether the task is active, see [`TaskStorage::is_active`].
    fn is_active(&self) -> bool {
        self.typed().is_active()
    }

    /// The number of active tasks keeping this task active. Can be negative under races.
    fn active_count(&self) -> i32 {
        match self.get_active_count().copied().unwrap_or(0) {
            ACTIVE_COUNT_SPILLED => self
                .get_activeness_state()
                .and_then(|state| state.spilled_active_count)
                .expect("a spilled active count must be in the activeness state"),
            count => count as i32,
        }
    }

    fn has_positive_active_count(&self) -> bool {
        self.active_count() > 0
    }

    fn is_active_until_clean(&self) -> bool {
        self.get_activeness_state()
            .is_some_and(|state| state.active_until_clean)
    }

    /// The activeness state, created if absent.
    fn activeness_state_mut_or_insert(&mut self, task_id: TaskId) -> &mut ActivenessState {
        if !self.has_activeness_state() {
            self.set_activeness_state(ActivenessState::new(task_id));
        }
        self.get_activeness_state_mut()
            .expect("activeness state should exist after set")
    }

    /// Removes the activeness state once it holds nothing.
    fn remove_activeness_state_if_empty(&mut self) {
        if self
            .get_activeness_state()
            .is_some_and(|state| state.is_empty())
        {
            self.take_activeness_state();
        }
    }

    /// Adds `delta` to the active count and returns the new count.
    fn add_active_count(&mut self, task_id: TaskId, delta: i32) -> i32 {
        let was_spilled = self.get_active_count() == Some(&ACTIVE_COUNT_SPILLED);
        let count = self.active_count() + delta;
        if count > ACTIVE_COUNT_SPILLED as i32 && count <= i16::MAX as i32 {
            self.set_active_count(count as i16);
            if was_spilled {
                if let Some(state) = self.get_activeness_state_mut() {
                    state.spilled_active_count = None;
                }
                self.remove_activeness_state_if_empty();
            }
        } else {
            self.activeness_state_mut_or_insert(task_id)
                .spilled_active_count = Some(count);
            self.set_active_count(ACTIVE_COUNT_SPILLED);
        }
        count
    }

    /// Makes the task inactive, returning the activeness state it had.
    fn take_all_activeness(&mut self) -> Option<ActivenessState> {
        self.set_active_count(0);
        self.take_activeness_state()
    }
}

impl<T: TaskStorageAccessors> ActivenessAccessors for T {}

/// Helper trait for drop_partial implementation. `CellData` and the
/// macro-generated `LazyField` arms also implement this trait so all
/// `filter_transient` / `custom_drop_partial` fields share one signature.
pub(crate) trait DropPartial {
    /// Drop persistent entries; preserve transient residue. Returns
    /// [`DropPartialOutcome`] so callers must explicitly distinguish the
    /// empty and residue cases.
    fn drop_partial(&mut self) -> DropPartialOutcome;
}

impl<T: IsTransient> DropPartial for Option<T> {
    fn drop_partial(&mut self) -> DropPartialOutcome {
        self.take_if(|v| !v.is_transient());
        if self.is_none() {
            DropPartialOutcome::Empty
        } else {
            DropPartialOutcome::HasResidue
        }
    }
}

impl<T: IsTransient + Hash + Eq, const I: usize> DropPartial for AutoSet<T, I> {
    fn drop_partial(&mut self) -> DropPartialOutcome {
        self.retain(|t| t.is_transient());
        if self.is_empty() {
            DropPartialOutcome::Empty
        } else {
            self.shrink_to_fit();
            DropPartialOutcome::HasResidue
        }
    }
}

impl<T: IsTransient + Copy + Eq + Hash, const I: usize> DropPartial for EdgeSet<T, I> {
    fn drop_partial(&mut self) -> DropPartialOutcome {
        self.retain(|t| t.is_transient());
        if self.is_empty() {
            DropPartialOutcome::Empty
        } else {
            self.shrink_to_fit();
            DropPartialOutcome::HasResidue
        }
    }
}
impl<T: IsTransient + Copy + Eq + Hash, G: EdgeGroup<T>, const I: usize> DropPartial
    for GroupedEdgeSet<T, G, I>
{
    fn drop_partial(&mut self) -> DropPartialOutcome {
        self.retain(|t| t.is_transient());
        if self.is_empty() {
            DropPartialOutcome::Empty
        } else {
            self.shrink_to_fit();
            DropPartialOutcome::HasResidue
        }
    }
}

impl<K: IsTransient + Hash + Eq, V: Eq, const I: usize> DropPartial for CounterMap<K, V, I> {
    fn drop_partial(&mut self) -> DropPartialOutcome {
        self.retain(|k, _v| k.is_transient());
        if self.is_empty() {
            DropPartialOutcome::Empty
        } else {
            self.shrink_to_fit();
            DropPartialOutcome::HasResidue
        }
    }
}
impl<K: IsTransient + Hash + Eq, V: IsTransient, const I: usize> DropPartial for AutoMap<K, V, I> {
    fn drop_partial(&mut self) -> DropPartialOutcome {
        self.retain(|k, v| k.is_transient() || v.is_transient());
        if self.is_empty() {
            DropPartialOutcome::Empty
        } else {
            self.shrink_to_fit();
            DropPartialOutcome::HasResidue
        }
    }
}
#[cfg(test)]
mod tests {
    // Only used by `test_schema_size`, which is 64-bit only.
    #[cfg(target_pointer_width = "64")]
    use std::mem::size_of;

    use turbo_tasks::{CellId, TaskId};

    use super::*;
    use crate::data::{AggregationNumber, CellRef, Dirtyness, OutputValue};

    #[test]
    fn test_accessors() {
        let mut storage = TaskStorage::new();

        // Inline direct fields (Option-wrapped)
        assert_eq!(storage.get_output(), None);
        assert_eq!(
            storage.set_output(OutputValue::Output(TaskId::new(1).unwrap())),
            None
        );
        assert_eq!(
            storage.get_output(),
            Some(&OutputValue::Output(TaskId::new(1).unwrap()))
        );

        assert_eq!(storage.get_aggregation_number(), None);
        storage.set_aggregation_number(AggregationNumber {
            base: 10,
            distance: 5,
            effective: 15,
        });
        assert!(storage.get_aggregation_number().is_some());

        // Inline collection fields (always present)
        storage.upper_mut().insert(TaskId::new(5).unwrap(), 3);
        assert_eq!(storage.upper().get(&TaskId::new(5).unwrap()), Some(&3));

        storage
            .output_dependent_mut()
            .insert(TaskId::new(5).unwrap());
        assert!(
            storage
                .output_dependent()
                .contains(&TaskId::new(5).unwrap())
        );

        // Lazy direct fields
        assert!(storage.get_dirty().is_none());
        storage.set_dirty(Dirtyness::SessionDependent);
        assert_eq!(storage.get_dirty(), Some(&Dirtyness::SessionDependent));

        // Lazy collection fields (None until accessed via _mut)
        assert!(storage.output_dependencies().is_none());
        storage
            .output_dependencies_mut()
            .insert(TaskId::new(10).unwrap());
        assert_eq!(storage.output_dependencies().unwrap().len(), 1);

        assert!(storage.children().is_none());
        storage.children_mut().insert(TaskId::new(20).unwrap());
        assert_eq!(storage.children().unwrap().len(), 1);

        // Lazy counter_map
        assert!(storage.followers().is_none());
        storage.followers_mut().insert(TaskId::new(30).unwrap(), 5);
        assert_eq!(
            storage.followers().unwrap().get(&TaskId::new(30).unwrap()),
            Some(&5)
        );
    }

    #[test]
    fn test_flag_fields() {
        let mut storage = TaskStorage::new();

        // Test that flags are default false
        assert!(!storage.flags.invalidator());
        assert!(!storage.flags.immutable());
        assert!(!storage.flags.current_session_clean());

        // Test setting flags
        storage.flags.set_immutable(true);
        assert!(storage.flags.immutable());
        assert!(!storage.flags.invalidator()); // Other flags unchanged

        storage.flags.set_invalidator(true);
        storage.flags.set_immutable(true);
        assert!(storage.flags.invalidator());
        assert!(storage.flags.immutable());

        // Test transient flag (current_session_clean)
        storage.flags.set_current_session_clean(true);
        assert!(storage.flags.current_session_clean());

        // Test persisted_bits only includes non-transient flags
        // optimization_pending=bit 0, deleted=bit 1 (meta, persisted)
        // invalidator=bit 2, immutable=bit 3 (data, persisted)
        // current_session_clean and the other transient flags come after
        let persisted = storage.flags.persisted_bits();
        assert_eq!(persisted, 0b1100); // invalidator + immutable

        // Test TaskFlags constants
        assert_eq!(TaskFlags::PERSISTED_MASK, 0b1111); // 4 persisted flags

        // Test set_persisted_bits preserves transient flags
        let mut storage2 = TaskStorage::new();
        storage2.flags.set_current_session_clean(true); // Set transient flag
        storage2.flags.set_persisted_bits(0b1000); // Set immutable only
        assert!(storage2.flags.immutable());
        assert!(!storage2.flags.invalidator());
        assert!(!storage2.flags.optimization_pending());
        assert!(!storage2.flags.deleted());
        assert!(storage2.flags.current_session_clean()); // Transient flag preserved
    }

    #[test]
    fn test_internal_state_flags() {
        // Test the new internal state flags (formerly InnerStorageState)
        let mut storage = TaskStorage::new();

        // All internal state flags should be default false
        assert!(!storage.flags.meta_restored());
        assert!(!storage.flags.data_restored());
        assert!(!storage.flags.meta_modified());
        assert!(!storage.flags.data_modified());
        assert!(!storage.flags.meta_snapshot_pending());
        assert!(!storage.flags.data_snapshot_pending());
        assert!(!storage.flags.prefetched());

        // Test setting restored flags
        storage.flags.set_meta_restored(true);
        storage.flags.set_data_restored(true);
        assert!(storage.flags.meta_restored());
        assert!(storage.flags.data_restored());

        // Test setting modified flags
        storage.flags.set_meta_modified(true);
        storage.flags.set_data_modified(true);
        assert!(storage.flags.meta_modified());
        assert!(storage.flags.data_modified());

        // Test setting snapshot flags
        storage.flags.set_meta_snapshot_pending(true);
        storage.flags.set_data_snapshot_pending(true);
        assert!(storage.flags.meta_snapshot_pending());
        assert!(storage.flags.data_snapshot_pending());

        // Test prefetched flag
        storage.flags.set_prefetched(true);
        assert!(storage.flags.prefetched());

        // Verify these are all transient (not in persisted_bits)
        // Only optimization_pending, deleted, invalidator and immutable should be persisted
        let persisted = storage.flags.persisted_bits();
        assert_eq!(persisted, 0b00); // No persisted flags set

        // Set a persisted flag and verify internal state flags are still transient
        storage.flags.set_immutable(true);
        let persisted = storage.flags.persisted_bits();
        assert_eq!(persisted, 0b1000); // Only immutable (bit 3)
    }

    // Helper to create encoder
    fn new_encoder(
        buffer: &mut turbo_bincode::TurboBincodeBuffer,
    ) -> turbo_bincode::TurboBincodeEncoder<'_> {
        bincode::enc::EncoderImpl::new(
            turbo_bincode::TurboBincodeWriter::new(buffer),
            turbo_bincode::TURBO_BINCODE_CONFIG,
        )
    }

    // Helper to create decoder
    fn new_decoder(buffer: &[u8]) -> turbo_bincode::TurboBincodeDecoder<'_> {
        bincode::de::DecoderImpl::new(
            turbo_bincode::TurboBincodeReader::new(buffer),
            turbo_bincode::TURBO_BINCODE_CONFIG,
            (),
        )
    }

    #[test]
    fn test_encode_decode_meta_roundtrip() {
        let mut original = TaskStorage::new();

        // Set inline meta fields via accessor methods
        original.set_aggregation_number(AggregationNumber {
            base: 10,
            distance: 5,
            effective: 15,
        });
        original.set_output(OutputValue::Output(TaskId::new(42).unwrap()));
        original.upper_mut().insert(TaskId::new(100).unwrap(), 7);
        original.upper_mut().insert(TaskId::new(200).unwrap(), 3);
        original.set_dirty(Dirtyness::SessionDependent);
        original.set_aggregated_dirty_container_count(5);
        original
            .aggregated_dirty_containers_mut()
            .insert(TaskId::new(50).unwrap(), 2);
        original.set_parent_count(3);
        // Transient ref count (should NOT be serialized).
        original.set_transient_ref_count(9);

        // Set transient flag (should NOT be serialized)
        original.flags.set_current_session_clean(true);

        // Set lazy meta fields (persisted)
        original.children_mut().insert(TaskId::new(1000).unwrap());
        original.children_mut().insert(TaskId::new(1001).unwrap());
        original
            .followers_mut()
            .insert(TaskId::new(2000).unwrap(), 4);

        // Encode meta fields using turbo_bincode
        let mut buffer = turbo_bincode::TurboBincodeBuffer::new();
        {
            let mut encoder = new_encoder(&mut buffer);
            original.encode_meta(&mut encoder).expect("encode failed");
        }

        // Decode into new storage
        let mut decoded = TaskStorage::new();
        // Set transient flag before decode to verify it's preserved
        decoded.flags.set_current_session_clean(true);

        {
            let mut decoder = new_decoder(&buffer);
            decoded.decode_meta(&mut decoder).expect("decode failed");
        }

        // Verify inline meta fields via accessor methods
        assert_eq!(
            decoded.get_aggregation_number(),
            original.get_aggregation_number()
        );
        assert_eq!(decoded.get_output(), original.get_output());
        assert_eq!(decoded.upper(), original.upper());
        // Verify lazy meta fields via accessor methods
        assert_eq!(decoded.get_dirty(), original.get_dirty());
        assert_eq!(
            decoded.get_aggregated_dirty_container_count(),
            original.get_aggregated_dirty_container_count()
        );
        assert_eq!(
            decoded.aggregated_dirty_containers(),
            original.aggregated_dirty_containers()
        );
        assert_eq!(decoded.get_parent_count(), Some(&3));
        // Transient parent count is NOT serialized; it stays at its default (absent == 0).
        assert_eq!(decoded.get_transient_ref_count(), None);

        // Note: invalidator and immutable are data category flags, not meta
        // They should NOT have changed during meta encode/decode
        assert!(!decoded.flags.invalidator()); // still default false
        assert!(!decoded.flags.immutable()); // still default false
        // Transient flag should be preserved (was set to true before decode)
        assert!(decoded.flags.current_session_clean());

        // Verify lazy meta fields
        assert_eq!(decoded.children().unwrap().len(), 2);
        assert!(
            decoded
                .children()
                .unwrap()
                .contains(&TaskId::new(1000).unwrap())
        );
        assert!(
            decoded
                .children()
                .unwrap()
                .contains(&TaskId::new(1001).unwrap())
        );
        assert_eq!(
            *decoded
                .followers()
                .unwrap()
                .get(&TaskId::new(2000).unwrap())
                .unwrap(),
            4
        );
    }

    #[test]
    fn test_encode_decode_data_roundtrip() {
        let mut original = TaskStorage::new();

        // Set inline data field via accessor methods
        original
            .output_dependent_mut()
            .insert(TaskId::new(10).unwrap());
        original
            .output_dependent_mut()
            .insert(TaskId::new(20).unwrap());

        // Set lazy data fields (persisted)
        original
            .output_dependencies_mut()
            .insert(TaskId::new(100).unwrap());
        original
            .output_dependencies_mut()
            .insert(TaskId::new(200).unwrap());
        original.cell_dependencies_mut().insert(CellRef {
            task: TaskId::new(1).unwrap(),
            cell: CellId::new(unsafe { turbo_tasks::ValueTypeId::new_unchecked(1) }, 0),
        });

        // Set lazy data transient field (should NOT be serialized)
        original
            .outdated_output_dependencies_mut()
            .insert(TaskId::new(999).unwrap());

        // Set data category flags (persisted)
        original.flags.set_invalidator(true);
        original.flags.set_immutable(true);

        // Encode data fields
        let mut buffer = turbo_bincode::TurboBincodeBuffer::new();
        {
            let mut encoder = new_encoder(&mut buffer);
            original.encode_data(&mut encoder).expect("encode failed");
        }

        // Decode into new storage
        let mut decoded = TaskStorage::new();

        {
            let mut decoder = new_decoder(&buffer);
            decoded.decode_data(&mut decoder).expect("decode failed");
        }

        // Verify inline data field
        assert_eq!(decoded.output_dependent().len(), 2);
        assert!(
            decoded
                .output_dependent()
                .contains(&TaskId::new(10).unwrap())
        );
        assert!(
            decoded
                .output_dependent()
                .contains(&TaskId::new(20).unwrap())
        );

        // Verify lazy data fields
        assert_eq!(decoded.output_dependencies().unwrap().len(), 2);
        assert!(
            decoded
                .output_dependencies()
                .unwrap()
                .contains(&TaskId::new(100).unwrap())
        );
        assert!(
            decoded
                .output_dependencies()
                .unwrap()
                .contains(&TaskId::new(200).unwrap())
        );
        assert_eq!(decoded.cell_dependencies().unwrap().len(), 1);

        // Verify transient fields were NOT decoded
        assert!(decoded.outdated_output_dependencies().is_none());

        // Verify data category flags were decoded
        assert!(decoded.flags.invalidator());
        assert!(decoded.flags.immutable());
    }

    #[test]
    fn test_encode_decode_empty_storage() {
        // Test that empty storage can be encoded/decoded
        let original = TaskStorage::new();

        // Encode meta
        let mut meta_buffer = turbo_bincode::TurboBincodeBuffer::new();
        {
            let mut encoder = new_encoder(&mut meta_buffer);
            original
                .encode_meta(&mut encoder)
                .expect("encode meta failed");
        }

        // Encode data
        let mut data_buffer = turbo_bincode::TurboBincodeBuffer::new();
        {
            let mut encoder = new_encoder(&mut data_buffer);
            original
                .encode_data(&mut encoder)
                .expect("encode data failed");
        }

        // Decode meta
        let mut decoded = TaskStorage::new();
        {
            let mut decoder = new_decoder(&meta_buffer);
            decoded
                .decode_meta(&mut decoder)
                .expect("decode meta failed");
        }

        // Decode data
        {
            let mut decoder = new_decoder(&data_buffer);
            decoded
                .decode_data(&mut decoder)
                .expect("decode data failed");
        }

        // Verify empty via accessor methods
        assert_eq!(decoded.get_aggregation_number(), None);
        assert_eq!(decoded.get_output(), None);
        assert!(decoded.upper().is_empty());
        assert!(decoded.output_dependent().is_empty());
        assert_eq!(decoded.children(), None);
        assert_eq!(decoded.output_dependencies(), None);
    }

    // ==========================================================================
    // drop_partial + restore_*_from round-trip with transient residue
    // ==========================================================================

    fn persistent_task(id: u32) -> TaskId {
        assert!(id & turbo_tasks::TRANSIENT_TASK_BIT == 0);
        TaskId::new(id).unwrap()
    }

    fn transient_task(id: u32) -> TaskId {
        TaskId::new(id | turbo_tasks::TRANSIENT_TASK_BIT).unwrap()
    }

    /// After `drop_partial(data=true)`, persistent entries in `filter_transient`
    /// data fields are cleared but transient residue must remain so transient
    /// dependents aren't silently lost. `restore_data_from` must then merge the
    /// persistent portion back in without clobbering the residue.
    #[test]
    fn drop_partial_retains_transient_residue_data() {
        let mut storage = TaskStorage::new();

        // Mix persistent and transient references in a filter_transient data field.
        storage.output_dependent_mut().insert(persistent_task(1));
        storage.output_dependent_mut().insert(persistent_task(2));
        storage.output_dependent_mut().insert(transient_task(3));

        // Lazy filter_transient data field.
        storage.cell_dependencies_mut().insert(CellRef {
            task: persistent_task(10),
            cell: CellId::new(unsafe { turbo_tasks::ValueTypeId::new_unchecked(1) }, 0),
        });

        // Mark as restored so the task is eligible for dropping.
        storage.flags.set_data_restored(true);
        storage.flags.set_meta_restored(true);

        assert_eq!(
            DropPartialOutcome::HasResidue,
            storage.drop_partial(true, false)
        );

        // Persistent entries gone; transient residue preserved.
        assert!(!storage.output_dependent().contains(&persistent_task(1)));
        assert!(!storage.output_dependent().contains(&persistent_task(2)));
        assert!(storage.output_dependent().contains(&transient_task(3)));
        assert_eq!(storage.output_dependent().len(), 1);
        // Lazy non-filter-transient residue: cell_dependencies had only persistent
        // entries and should be dropped entirely.
        assert!(storage.cell_dependencies().is_none());
        // data_restored cleared; meta_restored untouched.
        assert!(!storage.flags.data_restored());
        assert!(storage.flags.meta_restored());

        // Simulate a restore from disk: source has the persistent entries only
        // (transient ones would have been filtered during encode).
        let mut source = TaskStorage::new();
        source.output_dependent_mut().insert(persistent_task(1));
        source.output_dependent_mut().insert(persistent_task(2));

        storage.restore_data_from(source);

        // After restore: persistent + transient should both be present.
        assert!(storage.output_dependent().contains(&persistent_task(1)));
        assert!(storage.output_dependent().contains(&persistent_task(2)));
        assert!(storage.output_dependent().contains(&transient_task(3)));
        assert_eq!(storage.output_dependent().len(), 3);
    }

    /// Same idea for meta: transient `upper` keys (a `CounterMap` residue) must
    /// survive the drop and merge cleanly with the persistent upper set on
    /// restore.
    #[test]
    fn drop_partial_retains_transient_residue_meta() {
        let mut storage = TaskStorage::new();

        storage.upper_mut().insert(persistent_task(1), 1);
        storage.upper_mut().insert(transient_task(2), 1);

        // Also populate a lazy filter_transient meta field.
        storage.children_mut().insert(persistent_task(100));
        storage.children_mut().insert(transient_task(200));

        storage.flags.set_data_restored(true);
        storage.flags.set_meta_restored(true);

        assert_eq!(
            DropPartialOutcome::HasResidue,
            storage.drop_partial(false, true)
        );

        // Inline upper: transient residue remains.
        assert_eq!(storage.upper().len(), 1);
        assert_eq!(storage.upper().get(&transient_task(2)), Some(&1));
        // Lazy children: transient residue remains.
        assert_eq!(storage.children().unwrap().len(), 1);
        assert!(storage.children().unwrap().contains(&transient_task(200)));
        assert!(!storage.flags.meta_restored());
        assert!(storage.flags.data_restored());

        // Restore persistent meta fields.
        let mut source = TaskStorage::new();
        source.upper_mut().insert(persistent_task(1), 1);
        source.children_mut().insert(persistent_task(100));

        storage.restore_meta_from(source);

        // After restore: residue + persistent are both present.
        assert_eq!(storage.upper().len(), 2);
        assert_eq!(storage.upper().get(&persistent_task(1)), Some(&1));
        assert_eq!(storage.upper().get(&transient_task(2)), Some(&1));
        assert_eq!(storage.children().unwrap().len(), 2);
        assert!(storage.children().unwrap().contains(&persistent_task(100)));
        assert!(storage.children().unwrap().contains(&transient_task(200)));
    }

    /// `drop_partial` on a field with no transient entries must fully reset the
    /// field to default — this is the hot path we optimized for.
    #[test]
    fn drop_partial_resets_fields_without_transients() {
        let mut storage = TaskStorage::new();

        storage.output_dependent_mut().insert(persistent_task(1));
        storage.output_dependent_mut().insert(persistent_task(2));
        storage.flags.set_data_restored(true);
        storage.flags.set_meta_restored(true);

        // Only persistent entries → no `filter_transient` residue, but the
        // `meta_restored` transient flag is still set (we only dropped the
        // data category), so the authoritative outcome is `HasResidue`.
        assert_eq!(
            DropPartialOutcome::HasResidue,
            storage.drop_partial(true, false)
        );

        assert!(storage.output_dependent().is_empty());
    }

    /// Regression: `drop_partial(true, true)` must clear persisted flag bits
    /// so a fully-evicted task reports `is_empty()`. Before this, tasks with
    /// persistent data flags (e.g. `invalidator`, `immutable`) would get stuck
    /// as `NothingToEvict` because `self.flags.0 != 0` even though all data
    /// had been dropped.
    #[test]
    fn drop_partial_clears_persisted_flags_so_is_empty() {
        let mut storage = TaskStorage::new();
        storage.flags.set_data_restored(true);
        storage.flags.set_meta_restored(true);
        storage.flags.set_invalidator(true);
        storage.flags.set_immutable(true);

        // Drop both categories → both `*_restored` transient flags are
        // cleared, persisted flag bits are cleared, no residue. Outcome is
        // `Empty` and the caller can erase the entry.
        assert_eq!(DropPartialOutcome::Empty, storage.drop_partial(true, true));

        assert!(!storage.flags.invalidator());
        assert!(!storage.flags.immutable());
        assert!(!storage.flags.data_restored());
        assert!(!storage.flags.meta_restored());
        assert!(
            storage.is_empty(),
            "fully evicted storage should be is_empty() so it can be removed from the shard"
        );
    }

    /// Filter-transient `output`: when `output` is `Some(transient)` it must
    /// survive `drop_partial(meta=true)` so restore can merge the disk value
    /// back in (normally disk value would be `None` if current output was
    /// transient at encode time).
    #[test]
    fn drop_partial_retains_transient_output() {
        let mut storage = TaskStorage::new();
        storage.set_output(OutputValue::Output(transient_task(1)));
        storage.flags.set_data_restored(true);
        storage.flags.set_meta_restored(true);

        // Filter-transient `output` keeps its transient value → residue.
        assert_eq!(
            DropPartialOutcome::HasResidue,
            storage.drop_partial(false, true)
        );

        // Transient output retained.
        assert_eq!(
            storage.get_output(),
            Some(&OutputValue::Output(transient_task(1)))
        );
    }

    // ==========================================================================
    // cell_data custom_drop_partial dispatch
    // ==========================================================================

    mod cell_data_drop_partial {
        //! End-to-end: verify `TaskStorage::drop_partial` dispatches to
        //! `CellData::drop_partial`, and that `restore_data_from` merges the
        //! retained residue with incoming persistent entries instead of
        //! clobbering it. The per-variant partitioning is covered in
        //! `cell_data.rs` — here we only need one non-recoverable entry as
        //! residue and one recoverable entry to be dropped.
        use turbo_tasks::{self as turbo_tasks, VcValueType};

        use super::*;

        #[turbo_tasks::value]
        struct Keepable(#[allow(dead_code)] u32);

        #[turbo_tasks::value(serialization = "skip", evict = "last")]
        struct KeepMe(#[allow(dead_code)] u32);

        fn dummy_ref() -> SharedReference {
            SharedReference::new(triomphe::Arc::new(0u32))
        }

        fn keepable_cell(index: u32) -> CellId {
            CellId::new(Keepable::get_value_type_id(), index)
        }

        fn keep_me_cell(index: u32) -> CellId {
            CellId::new(KeepMe::get_value_type_id(), index)
        }

        #[test]
        fn drop_partial_retains_non_recoverable_entries() {
            let mut storage = TaskStorage::new();
            storage
                .cell_data_mut()
                .insert(keepable_cell(0), dummy_ref());
            storage.cell_data_mut().insert(keep_me_cell(1), dummy_ref());
            storage.flags.set_data_restored(true);
            storage.flags.set_meta_restored(true);

            // KeepMe is `evict = "last"` → non-recoverable → retained as
            // residue.
            assert_eq!(
                DropPartialOutcome::HasResidue,
                storage.drop_partial(true, false)
            );

            let cells = storage.cell_data().expect("residue keeps the variant");
            assert_eq!(cells.len(), 1);
            assert!(cells.contains_key(&keep_me_cell(1)));
            assert!(!cells.contains_key(&keepable_cell(0)));
        }

        #[test]
        fn drop_partial_removes_variant_when_all_recoverable() {
            let mut storage = TaskStorage::new();
            storage
                .cell_data_mut()
                .insert(keepable_cell(0), dummy_ref());
            storage.flags.set_data_restored(true);
            storage.flags.set_meta_restored(true);

            assert_eq!(
                DropPartialOutcome::HasResidue,
                storage.drop_partial(true, false)
            );

            assert!(
                storage.cell_data().is_none(),
                "variant is dropped when drop_partial empties it"
            );
        }

        #[test]
        fn restore_merges_residue_with_incoming() {
            let mut storage = TaskStorage::new();
            storage
                .cell_data_mut()
                .insert(keepable_cell(0), dummy_ref());
            storage.cell_data_mut().insert(keep_me_cell(1), dummy_ref());
            storage.flags.set_data_restored(true);
            storage.flags.set_meta_restored(true);

            assert_eq!(
                DropPartialOutcome::HasResidue,
                storage.drop_partial(true, false)
            );
            // Only KeepMe entry survives.
            assert_eq!(storage.cell_data().unwrap().len(), 1);

            // Simulate a restore: disk had only the persistable entry.
            let mut source = TaskStorage::new();
            source.cell_data_mut().insert(keepable_cell(0), dummy_ref());

            storage.restore_data_from(source);

            let cells = storage
                .cell_data()
                .expect("residue + incoming both present");
            assert_eq!(cells.len(), 2);
            assert!(cells.contains_key(&keepable_cell(0)));
            assert!(cells.contains_key(&keep_me_cell(1)));
        }

        #[test]
        fn drop_partial_meta_does_not_touch_cell_data() {
            let mut storage = TaskStorage::new();
            storage
                .cell_data_mut()
                .insert(keepable_cell(0), dummy_ref());
            storage.flags.set_data_restored(true);
            storage.flags.set_meta_restored(true);

            // Meta-only drop doesn't touch `cell_data` (data category), so
            // the data category stays non-empty → `HasResidue`.
            assert_eq!(
                DropPartialOutcome::HasResidue,
                storage.drop_partial(false, true)
            );

            // cell_data is category=data; meta-only drop leaves it alone.
            assert_eq!(storage.cell_data().unwrap().len(), 1);
        }
    }

    // ==========================================================================
    // Schema Size Tests
    // ==========================================================================

    // `hanging_detection` adds an `Arc<dyn Fn() -> String>` description to every `Event`, which
    // grows `LazyField` past the size asserted here. The feature is diagnostic-only, so the sizes
    // are not meaningful under it.
    #[test]
    #[cfg(all(target_pointer_width = "64", not(feature = "hanging_detection")))]
    fn test_schema_size() {
        assert_eq!(
            size_of::<TaskStorage>(),
            128,
            "TaskStorage size changed! Update this test."
        );
        // `LazyField` is 40 B = 32 B largest payload + 8 B discriminant.
        assert_eq!(
            size_of::<LazyField>(),
            40,
            "LazyField size changed! Update this test."
        );
    }
}
