//! Database layer for the persistent cache.
//!
//! - [`turbo`]: The [`TurboKeyValueDatabase`](turbo::TurboKeyValueDatabase), backed by
//!   `turbo-persistence`.
//! - [`key_value_database`]: The [`KeySpace`](key_value_database::KeySpace)s the data is stored in.
//! - [`write_batch`]: Buffers for keys and values written in a batch.
//! - [`db_versioning`] and [`db_invalidation`]: Versioned on-disk directories and cache
//!   invalidation.

pub mod db_invalidation;
pub mod db_versioning;
pub mod key_value_database;
pub mod turbo;
pub mod write_batch;
