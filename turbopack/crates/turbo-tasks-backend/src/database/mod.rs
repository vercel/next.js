//! Database layer for the persistent cache.
//!
//! - [`turbo`]: The [`TurboKeyValueDatabase`](turbo::TurboKeyValueDatabase), backed by
//!   `turbo-persistence`.
//! - [`segmented`]: The [`SegmentedDatabase`](segmented::SegmentedDatabase), a segmented
//!   dense-`TaskId` store with bitmap-ranked sparse block indexes and `pread` I/O.
//! - [`key_value_database`]: The [`KeySpace`](key_value_database::KeySpace)s used by
//!   `TurboKeyValueDatabase`.
//! - [`write_batch`]: Buffers for keys and values written in a batch.
//! - [`db_versioning`] and [`db_invalidation`]: Versioned on-disk directories and cache
//!   invalidation.

pub mod db_invalidation;
pub mod db_versioning;
pub mod key_value_database;
#[cfg(not(target_family = "wasm"))]
pub mod segmented;
pub mod turbo;
pub mod write_batch;
