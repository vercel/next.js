//! Ids of the worker threads and of the tasks they run.
//!
//! Both are plain numbers across the N-API boundary. Inside Rust, the newtypes keep them from being
//! mixed up.

use std::fmt;

/// Identifies a worker thread for its whole lifetime. It's allocated before the worker is
/// launched.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct WorkerId(pub(crate) u32);

impl fmt::Display for WorkerId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// Identifies one task, i.e. one operation's evaluation on a worker thread.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct TaskId(pub(crate) u32);

impl fmt::Display for TaskId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}
