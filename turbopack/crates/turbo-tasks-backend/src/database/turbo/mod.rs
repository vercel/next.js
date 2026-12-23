//! The persistent cache database, backed by `turbo-persistence`.
//!
//! [`TurboKeyValueDatabase`] uses the `turbo_persistence` crate, an embedded database optimized for
//! the turbo-tasks workload of large batch writes followed by random reads. Compaction depends on
//! the session: short sessions don't compact while running, and CI runs fully compact on shutdown
//! to reduce the cache size.

use std::{
    cmp::max,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant, SystemTime},
};

use anyhow::{Ok, Result};
use smallvec::SmallVec;
use turbo_persistence::{
    ArcBytes, CommitStats, CompactConfig, DbConfig, KeyBase, StoreKey, TurboPersistence,
    ValueBuffer,
};
use turbo_tasks::{
    message_queue::{TimingEvent, TraceEvent},
    parallel::available_parallelism,
    try_turbo_tasks,
};

use crate::{
    BackingStorageOptions,
    database::{key_value_database::KeySpace, write_batch::WriteBuffer},
};

mod parallel_scheduler;
pub(crate) use parallel_scheduler::TurboTasksParallelScheduler;

/// Number of key families, see [`KeySpace`] enum for their numbers.
pub const FAMILIES: usize = 4;

const COMPACTION_MESSAGE: &str = "Finished filesystem cache database compaction";

/// Returns the database configuration for the Turbopack persistent cache, mapping each
/// [`KeySpace`] to its persistence family config.
pub fn db_config() -> DbConfig<FAMILIES> {
    DbConfig {
        family_configs: std::array::from_fn(|i| KeySpace::from_index(i).family_config()),
        ..DbConfig::new()
    }
}

pub const COMPACT_CONFIG: CompactConfig = CompactConfig {
    max_space_amplification_percent: 50,
    min_bottom_merge_bytes: 1024 * 1024,
    max_files_above_bottom: 6,
    rewrite_per_fresh_byte: 3.0,
    size_ratio_percent: 100,
    max_merge_jobs: 16,
};

/// The persistent cache database, backed by `turbo_persistence::TurboPersistence` with one family
/// per [`KeySpace`].
///
/// Supports concurrent writes to a write batch and compaction. See the module documentation for how
/// compaction depends on [`BackingStorageOptions`].
pub struct TurboKeyValueDatabase {
    db: TurboPersistence<TurboTasksParallelScheduler, FAMILIES>,
    options: BackingStorageOptions,
    is_fresh: bool,
}

impl TurboKeyValueDatabase {
    pub fn new(versioned_path: PathBuf, options: BackingStorageOptions) -> Result<Self> {
        assert!(
            !options.skip_compaction || options.is_short_session,
            "skip_compaction=true requires is_short_session=true"
        );
        let db = TurboPersistence::open_with_config(versioned_path, db_config())?;
        let is_fresh = db.is_empty();
        Ok(Self {
            db,
            options,
            is_fresh,
        })
    }

    /// Construct an empty, read-only database that never touches the filesystem. Used for the
    /// in-process "noop" backing storage. Reads return None; writes would bail (but no callers
    /// write — see `BackendOptions::storage_mode = None`).
    pub fn empty_in_memory() -> Self {
        Self {
            db: TurboPersistence::empty_in_memory_with_config(db_config()),
            options: BackingStorageOptions {
                is_ci: false,
                is_short_session: true,
                skip_compaction: true,
            },
            is_fresh: true,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.db.is_empty()
    }

    pub fn get(&self, key_space: KeySpace, key: &[u8]) -> Result<Option<ArcBytes>> {
        self.db.get(key_space as usize, &key)
    }

    /// Looks up many keys at once. See [`TurboPersistence::batch_get`] for how `on_result` is
    /// called.
    pub fn batch_get(
        &self,
        key_space: KeySpace,
        keys: &[&[u8]],
        on_result: impl Fn(usize, Option<ArcBytes>) -> Result<()> + Sync,
    ) -> Result<()> {
        self.db.batch_get(key_space as usize, keys, on_result)
    }

    /// Looks up a key and returns all matching values.
    ///
    /// Useful for keyspaces where keys are hashes and collisions are possible (e.g., TaskCache).
    pub fn get_multiple(&self, key_space: KeySpace, key: &[u8]) -> Result<SmallVec<[ArcBytes; 1]>> {
        self.db.get_multiple(key_space as usize, &key)
    }

    pub fn write_batch(&self) -> Result<TurboWriteBatch<'_>> {
        Ok(TurboWriteBatch {
            batch: self.db.write_batch()?,
            db: &self.db,
        })
    }

    /// Called when the database has been invalidated via
    /// [`crate::kv_backing_storage::TurboBackingStorage::invalidate`].
    ///
    /// This typically means that we'll restart the process or `turbo-tasks` soon with a fresh
    /// database. If this happens, there's no point in writing anything else to disk, or flushing
    /// during [`TurboKeyValueDatabase::shutdown`].
    pub fn prevent_writes(&self) {}

    /// Triggers compaction of the database.
    ///
    /// Returns `Ok(Some(stats))` with the bytes written/deleted if compaction actually merged
    /// files, `Ok(None)` if there was nothing to compact.
    pub fn compact(&self) -> Result<Option<CommitStats>> {
        if self.options.is_short_session || self.db.is_empty() {
            return Ok(None);
        }
        do_compact(
            &self.db,
            COMPACTION_MESSAGE,
            available_parallelism().map_or(4, |c| max(4, c.get() / 2)),
        )
    }

    /// Returns true if the database is in an unrecoverable error state where a previous write or
    /// compaction failed and the rollback also failed, permanently disabling further writes.
    pub fn has_unrecoverable_write_error(&self) -> bool {
        self.db.has_unrecoverable_write_error()
    }

    pub fn shutdown(&self) {
        // Compact the database on shutdown
        // (Avoid compacting a fresh database since we don't have any usage info yet)
        if !self.is_fresh && !self.options.skip_compaction {
            let result = if self.options.is_ci {
                // Fully compact in CI to reduce cache size
                do_compact(&self.db, COMPACTION_MESSAGE, usize::MAX)
            } else {
                // Compact with a reasonable limit in non-CI environments
                do_compact(
                    &self.db,
                    COMPACTION_MESSAGE,
                    available_parallelism().map_or(4, |c| max(4, c.get())),
                )
            };
            if let Err(err) = result {
                // Compacting failures are generally not fatal, so just log them
                eprintln!("WARNING: Compacting the database failed {err}");
            }
        }
        // Shutdown the database
        self.db.shutdown()
    }
}

fn do_compact(
    db: &TurboPersistence<TurboTasksParallelScheduler, FAMILIES>,
    message: &'static str,
    max_merge_jobs: usize,
) -> Result<Option<CommitStats>> {
    let start = Instant::now();
    // SystemTime for wall-clock timestamps in trace events (Instant has no
    // defined epoch so it can't be used for cross-process trace correlation).
    let wall_start = SystemTime::now();
    let stats = db.compact(&CompactConfig {
        max_merge_jobs,
        ..COMPACT_CONFIG
    })?;
    // Compaction can run outside of turbo-tasks (e.g. in tests), then there is nobody to report to.
    if let Some(stats) = stats
        && let Some(turbo_tasks) = try_turbo_tasks()
    {
        let elapsed = start.elapsed();
        // avoid spamming the event queue with information about fast operations
        if elapsed > Duration::from_secs(10) {
            turbo_tasks
                .send_compilation_event(Arc::new(TimingEvent::new(message.to_string(), elapsed)));
        }
        turbo_tasks.send_compilation_event(Arc::new(TraceEvent::new_with_duration(
            "turbopack-compaction",
            true,
            wall_start,
            elapsed,
            serde_json::json!([
                ["bytes_written", stats.bytes_written],
                ["bytes_deleted", stats.bytes_deleted],
            ]),
        )));
    }
    Ok(stats)
}

/// A write batch of the [`TurboKeyValueDatabase`]. Writes take `&self`, so multiple threads can
/// write to the same batch concurrently.
pub struct TurboWriteBatch<'a> {
    batch: turbo_persistence::WriteBatch<
        'a,
        WriteBuffer<'static>,
        TurboTasksParallelScheduler,
        FAMILIES,
    >,
    db: &'a TurboPersistence<TurboTasksParallelScheduler, FAMILIES>,
}

impl<'a> TurboWriteBatch<'a> {
    pub fn get(&self, key_space: KeySpace, key: &[u8]) -> Result<Option<ArcBytes>> {
        self.db.get(key_space as usize, &key)
    }

    pub fn commit(self) -> Result<CommitStats> {
        self.db.commit_write_batch(self.batch)
    }

    pub fn put(
        &self,
        key_space: KeySpace,
        key: WriteBuffer<'_>,
        value: WriteBuffer<'_>,
    ) -> Result<()> {
        self.batch
            .put(key_space as u32, key.into_static(), value.into())
    }

    /// Writes a delete (tombstone) for `key` into the write batch.
    ///
    /// Use [`Self::delete_value`] to remove a single mapping from a MultiValue KeySpace
    pub fn delete(&self, key_space: KeySpace, key: WriteBuffer<'_>) -> Result<()> {
        self.batch.delete(key_space as u32, key.into_static())
    }

    /// Writes a tombstone for a single `key` -> `value` mapping, leaving other values under `key`
    /// intact. Only valid for `MultiValue` families (`TaskCache`).
    pub fn delete_value(
        &self,
        key_space: KeySpace,
        key: WriteBuffer<'_>,
        value: WriteBuffer<'_>,
    ) -> Result<()> {
        self.batch
            .delete_value(key_space as u32, key.into_static(), value.into())
    }

    /// Flushes a key space of the write batch, reducing the amount of buffered memory used.
    /// Does not commit any data persistently.
    ///
    /// Safety: Caller must ensure that no concurrent put operation is happening on the flushed
    /// key space.
    pub unsafe fn flush(&self, key_space: KeySpace) -> Result<()> {
        unsafe { self.batch.flush(key_space as u32) }
    }
}

impl KeyBase for WriteBuffer<'_> {
    fn len(&self) -> usize {
        (**self).len()
    }

    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        state.write(self);
    }

    #[inline]
    fn as_u32_le(&self) -> Option<u32> {
        <[u8; 4]>::try_from(&**self).ok().map(u32::from_le_bytes)
    }
}

impl StoreKey for WriteBuffer<'_> {
    fn as_slice(&self) -> &[u8] {
        self
    }
}

impl PartialEq for WriteBuffer<'_> {
    fn eq(&self, other: &Self) -> bool {
        **self == **other
    }
}

impl Eq for WriteBuffer<'_> {}

impl Ord for WriteBuffer<'_> {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (**self).cmp(&**other)
    }
}

impl PartialOrd for WriteBuffer<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl<'l> From<WriteBuffer<'l>> for ValueBuffer<'l> {
    fn from(val: WriteBuffer<'l>) -> Self {
        match val {
            WriteBuffer::Borrowed(b) => ValueBuffer::Borrowed(b),
            WriteBuffer::Owned(b) => ValueBuffer::Owned(b),
        }
    }
}
