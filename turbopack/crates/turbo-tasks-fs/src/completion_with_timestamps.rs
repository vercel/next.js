use std::time::{SystemTime, UNIX_EPOCH};

/// Returned by [`FileSystem::track_file_with_timestamps`][crate::FileSystem]: a
/// subscription to the content of a file that also reports until when a change of the file might
/// have gone unnoticed by readers.
///
/// External readers (for example a webpack loader running in Node.js) often report the files they
/// read only after reading them. A file that changed between the read and the subscription would
/// not cause an invalidation, so readers can use
/// [`CompletionWithTimestamps::may_have_changed_since`] to detect that case.
///
/// It only stores the aggregated [`CompletionWithTimestamps::unknown_before_timestamp`], not the
/// raw modification time itself. File changes reach the tracking task through the content
/// subscription, so a modification time that changed while the content stayed the same (e.g. after
/// a fresh git clone) doesn't invalidate readers.
///
/// Cells are never considered equal (`cell = "new"`, like [`Completion`][turbo_tasks::Completion]):
/// every execution of the tracking task invalidates its readers. A content change re-executes the
/// tracking task, but the aggregated timestamp can stay the same (e.g. when a tool like `cp -p`
/// restored the previous modification time), so comparing values could hide that change. A changed
/// modification time alone doesn't invalidate the tracking task through its content subscription.
///
/// All timestamps are nanoseconds since the Unix epoch.
#[turbo_tasks::value(shared, cell = "new")]
#[derive(Debug)]
pub struct CompletionWithTimestamps {
    /// The latest point in time at which a change of the file might have gone unnoticed by
    /// readers, or `None` if there is nothing that could have changed (the file doesn't exist and
    /// no ancestor directory could be found, or the path is denied).
    pub unknown_before_timestamp: Option<u64>,
}

/// The modification time of a tracked file, used to compute
/// [`CompletionWithTimestamps::unknown_before_timestamp`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mtime {
    /// The modification time, in nanoseconds since the Unix epoch.
    Known(u64),
    /// The file doesn't exist (or is denied).
    ///
    /// Creating or deleting a file changes the modification time of its directory, so this carries
    /// the modification time of the nearest existing ancestor directory. That detects a file that
    /// was deleted after it was read. `None` if no ancestor within the file system root exists (or
    /// the path is denied), so there is nothing that could have changed.
    NotFound { ancestor_mtime: Option<u64> },
    /// The modification time couldn't be determined (e.g. a permission or I/O error), so the file
    /// might have changed at any point.
    Unknown,
}

/// Slack for the comparison of a loader's start time with modification times: the kernel can take
/// file timestamps from a coarse clock that lags behind [`SystemTime::now`] by a few milliseconds,
/// so a file written right after a reader started could look like it was modified before.
const MTIME_CLOCK_SLACK_NS: u64 = 10_000_000;

/// File systems store modification times with different accuracies, from nanoseconds (e.g. ext4,
/// APFS) over 100ns (NTFS) to whole seconds (e.g. HFS+, ext3) or even two seconds (FAT). They
/// floor the actual modification time to that accuracy.
const ACCURACIES_NS: [u64; 6] = [2_000_000_000, 1_000_000_000, 1_000_000, 1_000, 100, 1];

/// Infers the accuracy of the file system from an observed modification time: the coarsest
/// supported accuracy that the modification time is a multiple of. A modification time that
/// happens to be a multiple of a coarser accuracy yields a too coarse accuracy, which only makes
/// [`CompletionWithTimestamps::may_have_changed_since`] more conservative.
pub(crate) fn infer_mtime_accuracy(mtime: u64) -> u64 {
    ACCURACIES_NS
        .into_iter()
        .find(|accuracy| mtime.is_multiple_of(*accuracy))
        .unwrap_or(1)
}

/// The latest point in time at which the file could actually have been modified, given that the
/// file system floored the modification time to its (inferred) accuracy.
pub(crate) fn round_to_accuracy(mtime: u64) -> u64 {
    mtime.saturating_add(infer_mtime_accuracy(mtime) - 1)
}

impl CompletionWithTimestamps {
    /// Computes the result from `read_timestamp`, when the tracking observed the file content's
    /// subscription, and the file's modification time `mtime` after that point.
    ///
    /// The content may have been cached and its subscription attached earlier, so
    /// `read_timestamp` is a conservative upper bound: it can cause an unnecessary re-run, but not
    /// hide a change before the observation. A change can't have gone unnoticed after the (rounded
    /// up) modification time. The modification time is extended by a small slack (10ms) to account
    /// for coarse file system clocks. The observation time isn't, so a reader that started after
    /// it (e.g. a re-run) is never affected.
    pub fn new(mtime: Mtime, read_timestamp: u64) -> Self {
        let unknown_before_timestamp = match mtime {
            Mtime::Known(mtime)
            | Mtime::NotFound {
                ancestor_mtime: Some(mtime),
            } => Some(
                read_timestamp.min(round_to_accuracy(mtime).saturating_add(MTIME_CLOCK_SLACK_NS)),
            ),
            Mtime::NotFound {
                ancestor_mtime: None,
            } => None,
            Mtime::Unknown => Some(read_timestamp),
        };
        Self {
            unknown_before_timestamp,
        }
    }

    /// Whether the file might have been changed at or after `started` without the reader having
    /// been subscribed to that change. See [`may_have_changed_since`].
    pub fn may_have_changed_since(&self, started: u64, now: u64) -> bool {
        may_have_changed_since(self.unknown_before_timestamp, started, now)
    }
}

/// Whether a tracked file with the given
/// [`CompletionWithTimestamps::unknown_before_timestamp`] might have been changed at or after
/// `started` (when the reader started) without the reader having been subscribed to that change.
/// That is the case if the content subscription was observed only after `started` and the file was
/// (possibly) modified after `started`, or its modification time is unknown.
///
/// `now` must be taken after the tracking results were read. A bound after `now` can't come from a
/// subscription observed with the current clock: it was computed by an earlier execution with a
/// clock that was ahead (e.g. restored from a persistent cache written on another machine, or
/// before the clock was set back). Such a bound is ignored. Otherwise every re-run of the reader
/// would start before that bound and invalidate itself again until the clock catches up.
///
/// This is a heuristic based on modification times: tools that set modification times to the
/// past or clocks that are out of sync aren't detected.
pub fn may_have_changed_since(
    unknown_before_timestamp: Option<u64>,
    started: u64,
    now: u64,
) -> bool {
    unknown_before_timestamp
        .is_some_and(|unknown_before| started <= unknown_before && unknown_before <= now)
}

/// Returned by [`FileSystemPath::track_glob_with_timestamps`][crate::FileSystemPath]: tracks all
/// files matching a glob like [`CompletionWithTimestamps`] does for a single file. Like
/// [`CompletionWithTimestamps`], cells are never considered equal, so a changed matched file or
/// directory listing always invalidates readers.
#[turbo_tasks::value(shared, cell = "new")]
#[derive(Debug)]
pub struct GlobCompletionWithTimestamps {
    /// The maximum of [`CompletionWithTimestamps::unknown_before_timestamp`] of all matched files.
    pub unknown_before_timestamp: Option<u64>,
}

impl GlobCompletionWithTimestamps {
    /// Aggregates the results of the matched files (and of nested globs).
    pub fn new(unknown_before_timestamps: impl IntoIterator<Item = Option<u64>>) -> Self {
        Self {
            unknown_before_timestamp: unknown_before_timestamps.into_iter().flatten().max(),
        }
    }

    /// Whether any of the matched files might have been changed at or after `started` without the
    /// reader having been subscribed to that change. See [`may_have_changed_since`].
    pub fn may_have_changed_since(&self, started: u64, now: u64) -> bool {
        may_have_changed_since(self.unknown_before_timestamp, started, now)
    }
}

/// Converts a [`SystemTime`] to nanoseconds since the Unix epoch, as used by
/// [`CompletionWithTimestamps`]. Times before the epoch are clamped to it.
pub fn system_time_to_nanos(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).map_or(0, |duration| {
        duration.as_nanos().try_into().unwrap_or(u64::MAX)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: u64 = 1_000_000_000;
    const MS: u64 = 1_000_000;
    /// The current time when the tracking results are evaluated, after every time in the tests.
    const NOW: u64 = 10_000 * S;

    fn completion(mtime: Option<u64>, read_timestamp: u64) -> CompletionWithTimestamps {
        CompletionWithTimestamps::new(
            mtime.map_or(
                Mtime::NotFound {
                    ancestor_mtime: None,
                },
                Mtime::Known,
            ),
            read_timestamp,
        )
    }

    fn not_found(ancestor_mtime: u64, read_timestamp: u64) -> CompletionWithTimestamps {
        CompletionWithTimestamps::new(
            Mtime::NotFound {
                ancestor_mtime: Some(ancestor_mtime),
            },
            read_timestamp,
        )
    }

    #[test]
    fn infers_accuracy() {
        assert_eq!(infer_mtime_accuracy(1_700_000_000 * S + 123_456_789), 1);
        assert_eq!(infer_mtime_accuracy(1_700_000_000 * S + 123_456_700), 100);
        assert_eq!(infer_mtime_accuracy(1_700_000_000 * S + 123_456_000), 1_000);
        assert_eq!(infer_mtime_accuracy(1_700_000_000 * S + 123 * MS), MS);
        assert_eq!(infer_mtime_accuracy(1_700_000_001 * S), S);
        assert_eq!(infer_mtime_accuracy(1_700_000_000 * S), 2 * S);
    }

    #[test]
    fn rounds_up_to_the_end_of_the_accuracy() {
        assert_eq!(round_to_accuracy(5 * S + 7), 5 * S + 7);
        assert_eq!(round_to_accuracy(5 * S + 123 * MS), 5 * S + 124 * MS - 1);
        assert_eq!(round_to_accuracy(5 * S), 6 * S - 1);
        assert_eq!(round_to_accuracy(4 * S), 6 * S - 1);
        assert_eq!(round_to_accuracy(u64::MAX), u64::MAX);
    }

    #[test]
    fn stores_only_the_aggregated_timestamp() {
        // Modification time before the read: rounded up plus the slack.
        assert_eq!(
            completion(Some(5 * S + 7), 9 * S).unknown_before_timestamp,
            Some(5 * S + 7 + 10 * MS)
        );
        // Modification time after the read: the read time.
        assert_eq!(
            completion(Some(9 * S + 7), 9 * S).unknown_before_timestamp,
            Some(9 * S)
        );
        // Different modification times far before the observation compare equal when they round
        // to the same bound.
        assert_eq!(
            completion(Some(4 * S), 9 * S),
            completion(Some(5 * S), 9 * S)
        );
    }

    #[test]
    fn old_file_did_not_change() {
        let started = 1_000 * S + 500 * MS + 3;
        assert!(!completion(Some(10 * S + 1), started + 1).may_have_changed_since(started, NOW));
        // Before the start (and the clock slack), with nanosecond accuracy.
        assert!(
            !completion(Some(started - 20 * MS), started + 1).may_have_changed_since(started, NOW)
        );
    }

    #[test]
    fn mtime_within_the_clock_slack_changed() {
        // A coarse kernel clock can report a write right after the start as slightly before it.
        let started = 1_000 * S + 500 * MS + 3;
        assert!(
            completion(Some(started - 5 * MS), started + 1).may_have_changed_since(started, NOW)
        );
        assert!(
            !completion(Some(started - 11 * MS), started + 1).may_have_changed_since(started, NOW)
        );
    }

    #[test]
    fn clock_slack_does_not_apply_to_the_read_time() {
        // The slack must not affect readers that started after the read, otherwise a re-run could
        // be invalidated again.
        let started = 1_000 * S + 500 * MS + 3;
        assert!(!completion(Some(started + 1), started - 1).may_have_changed_since(started, NOW));
        assert!(
            !completion(Some(started - 5 * MS), started - 1).may_have_changed_since(started, NOW)
        );
    }

    #[test]
    fn file_modified_after_start_changed() {
        let started = 1_000 * S + 500 * MS + 3;
        assert!(completion(Some(started), started + 1).may_have_changed_since(started, NOW));
        assert!(completion(Some(started + 7), started + 9).may_have_changed_since(started, NOW));
    }

    #[test]
    fn coarse_mtime_in_the_same_unit_changed() {
        // Started at 1000.5s, the file system reports 1000s with 2s accuracy: the file might have
        // been modified at 1001s.
        let started = 1_000 * S + 500 * MS + 3;
        assert!(completion(Some(1_000 * S), started + 1).may_have_changed_since(started, NOW));
        // 1s accuracy.
        assert!(
            completion(Some(1_001 * S), 1_001 * S + 4).may_have_changed_since(1_001 * S + 3, NOW)
        );
        // The previous unit is before the start.
        assert!(!completion(Some(998 * S), started + 1).may_have_changed_since(started, NOW));
    }

    #[test]
    fn read_before_start_did_not_change() {
        // The content was already read (and subscribed to) when the reader started, so any change
        // invalidated the reader. This also makes re-executions converge.
        let started = 1_000 * S + 500 * MS + 3;
        assert!(!completion(Some(started + 5), started - 1).may_have_changed_since(started, NOW));
    }

    #[test]
    fn missing_file_without_ancestor_did_not_change() {
        assert_eq!(completion(None, 2_000 * S).unknown_before_timestamp, None);
        assert!(!completion(None, 2_000 * S).may_have_changed_since(1_000 * S, NOW));
    }

    #[test]
    fn missing_file_uses_the_ancestor_mtime() {
        let started = 1_000 * S + 500 * MS + 3;
        // The directory changed after the start, e.g. the file was deleted after it was read.
        assert!(not_found(started + 7, started + 9).may_have_changed_since(started, NOW));
        // The directory didn't change since long before the start.
        assert!(!not_found(10 * S + 1, started + 1).may_have_changed_since(started, NOW));
        // Still converges: a reader that started after the read isn't affected.
        assert!(!not_found(started + 7, started - 1).may_have_changed_since(started, NOW));
    }

    #[test]
    fn unknown_mtime_might_have_changed() {
        let unknown =
            |read_timestamp| CompletionWithTimestamps::new(Mtime::Unknown, read_timestamp);
        assert_eq!(unknown(2_000 * S).unknown_before_timestamp, Some(2_000 * S));
        assert!(unknown(2_000 * S).may_have_changed_since(1_000 * S, NOW));
        // Still converges: a reader that started after the read isn't affected.
        assert!(!unknown(1_000 * S).may_have_changed_since(2_000 * S, NOW));
    }

    #[test]
    fn readers_decide_independently() {
        // Two readers started before the content was read, so both are affected.
        let tracked = completion(Some(1_000 * S + 7), 1_000 * S + 9);
        assert!(tracked.may_have_changed_since(1_000 * S + 1, NOW));
        assert!(tracked.may_have_changed_since(1_000 * S + 5, NOW));
        // A reader that started after the read is not.
        assert!(!tracked.may_have_changed_since(1_000 * S + 10, NOW));
    }

    #[test]
    fn bound_after_now_is_ignored() {
        // Computed by an earlier execution with a clock that was ahead (e.g. a persistent cache
        // written on another machine, or the clock was set back). Re-runs would otherwise keep
        // invalidating themselves until the clock catches up.
        let started = 1_000 * S + 500 * MS + 3;
        let ahead = completion(Some(started + 60 * S), started + 61 * S);
        assert!(!ahead.may_have_changed_since(started, started + 2));
        // Once the clock passed the bound, it applies again.
        assert!(ahead.may_have_changed_since(started, started + 61 * S));
        // A bound computed with the current clock is never after `now`.
        let current = completion(Some(started + 1), started + 2);
        assert!(current.may_have_changed_since(started, started + 2));
        assert!(!may_have_changed_since(
            Some(started + 3),
            started,
            started + 2
        ));
    }

    #[test]
    fn glob_uses_the_latest_unknown_before_timestamp() {
        let started = 1_000 * S + 3;
        let old = completion(Some(10 * S + 1), started + 1);
        let changed = completion(Some(started + 5), started + 9);
        let missing = completion(None, started + 9);
        let glob = |files: &[&CompletionWithTimestamps]| {
            GlobCompletionWithTimestamps::new(files.iter().map(|f| f.unknown_before_timestamp))
        };
        assert!(!glob(&[&old]).may_have_changed_since(started, NOW));
        assert!(!glob(&[&old, &missing]).may_have_changed_since(started, NOW));
        assert!(glob(&[&old, &changed]).may_have_changed_since(started, NOW));
        assert!(!glob(&[]).may_have_changed_since(started, NOW));
    }
}
