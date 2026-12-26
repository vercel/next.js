//! Metadata-based ("mtime") validation of [`DiskFileSystem`][crate::DiskFileSystem] reads.
//!
//! By default, `DiskFileSystem::read`, `read_link` and `raw_read_dir` depend on
//! [`Completion::session_dependent`]: after restoring the persistent cache, they are re-executed,
//! which reads the full content of every file and directory that was read before.
//!
//! When enabled with the `TURBO_ENGINE_FS_MTIME_NODE_MODULES` environment variable, these
//! operations on paths inside a `node_modules` directory depend on a session dependent metadata
//! task (see [`PathStamp`]) instead, which only `stat`s the path.
//! After a restore, the operation is usually only re-executed if the metadata changed. Metadata
//! errors, untracked symlink resolution, and paths that changed in the previous session still cause
//! the operation to be re-executed.

#[cfg(test)]
use std::sync::atomic::{AtomicU8, Ordering};
use std::{
    env,
    fs::Metadata,
    io::{self, ErrorKind},
    sync::LazyLock,
    time::UNIX_EPOCH,
};

use anyhow::Result;
use bincode::{Decode, Encode};
use turbo_tasks::{Completion, NonLocalValue, Vc};

/// The environment variable that enables metadata-based validation for paths in `node_modules`.
///
/// Set it to `1` or `true` to enable it. It's read once per process. Changing it between restarts
/// that use the same persistent cache invalidates the affected reads.
///
/// Known limitation: a change made while no process is running that leaves the metadata of the
/// path identical (same entry kind, modification time, size and, on Unix, inode) isn't detected
/// when restoring the persistent cache.
pub const MTIME_NODE_MODULES_ENV_VAR: &str = "TURBO_ENGINE_FS_MTIME_NODE_MODULES";

static MTIME_NODE_MODULES_ENV: LazyLock<bool> = LazyLock::new(|| {
    env::var(MTIME_NODE_MODULES_ENV_VAR)
        .is_ok_and(|value| value == "1" || value.eq_ignore_ascii_case("true"))
});

#[cfg(test)]
const OVERRIDE_UNSET: u8 = 0;
#[cfg(test)]
const OVERRIDE_DISABLED: u8 = 1;
#[cfg(test)]
const OVERRIDE_ENABLED: u8 = 2;

/// Overrides the environment variable in tests.
#[cfg(test)]
static MTIME_NODE_MODULES_OVERRIDE: AtomicU8 = AtomicU8::new(OVERRIDE_UNSET);

/// Overrides [`MTIME_NODE_MODULES_ENV_VAR`] for the current process. `None` restores the value of
/// the environment variable. Changing it while a turbo-tasks instance is running doesn't
/// invalidate anything.
#[cfg(test)]
pub(crate) fn set_mtime_node_modules_override_for_testing(value: Option<bool>) {
    MTIME_NODE_MODULES_OVERRIDE.store(
        match value {
            None => OVERRIDE_UNSET,
            Some(false) => OVERRIDE_DISABLED,
            Some(true) => OVERRIDE_ENABLED,
        },
        Ordering::SeqCst,
    );
}

#[cfg(not(test))]
fn mtime_node_modules_setting() -> bool {
    *MTIME_NODE_MODULES_ENV
}

#[cfg(test)]
fn mtime_node_modules_setting() -> bool {
    match MTIME_NODE_MODULES_OVERRIDE.load(Ordering::SeqCst) {
        OVERRIDE_DISABLED => false,
        OVERRIDE_ENABLED => true,
        _ => *MTIME_NODE_MODULES_ENV,
    }
}

/// Exposes the process-wide setting to tasks. It's session dependent, so reads that depend on it
/// are invalidated when the setting changes between restarts.
#[turbo_tasks::function(session_dependent)]
fn mtime_node_modules_enabled() -> Vc<bool> {
    Vc::cell(mtime_node_modules_setting())
}

/// Returns `true` if `path` (a unix-style path relative to the filesystem root) has a
/// `node_modules` segment.
fn has_node_modules_segment(path: &str) -> bool {
    path.split('/').any(|segment| segment == "node_modules")
}

/// Decides how the current execution of a read operation for `path` is validated after
/// restoring the persistent cache. Returns `true` if the operation should depend on a
/// [`PathStamp`]. Otherwise, the operation depends on [`Completion::session_dependent`], so it is
/// re-executed after a restore.
///
/// Must be called within the task of the read operation.
pub(crate) async fn use_path_stamp(path: &str) -> Result<bool> {
    // Only reads that can be reused across sessions need to depend on the tracked flag. Other reads
    // are re-executed after a restore anyway.
    if has_node_modules_segment(path)
        && mtime_node_modules_setting()
        && *mtime_node_modules_enabled().await?
    {
        Ok(true)
    } else {
        Completion::session_dependent().await?;
        Ok(false)
    }
}

/// The kind of read operation a [`PathStamp`] validates.
#[turbo_tasks::task_input]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Encode, Decode)]
pub(crate) enum PathStampKind {
    /// `read`: follows symlinks, tracks file changes.
    File,
    /// `raw_read_dir`: follows symlinks, tracks directory changes.
    Directory,
    /// `read_link`: doesn't follow symlinks, tracks file changes.
    Link,
}

impl PathStampKind {
    pub(crate) fn follows_symlinks(self) -> bool {
        match self {
            PathStampKind::File | PathStampKind::Directory => true,
            PathStampKind::Link => false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, NonLocalValue, Encode, Decode)]
pub(crate) enum PathStampEntryKind {
    File,
    Directory,
    Symlink,
    Other,
}

/// The result of a metadata-only check of a path.
#[turbo_tasks::value(shared)]
#[derive(Clone, Debug)]
pub(crate) enum PathStamp {
    /// The path doesn't exist.
    NotFound,
    /// The path exists.
    Exists {
        kind: PathStampEntryKind,
        /// Modification time, as nanoseconds since the unix epoch.
        modified_nanos: u128,
        size: u64,
        /// The inode number on Unix, `0` elsewhere.
        inode: u64,
        /// How often the stamp was re-computed in the current session after its first
        /// computation. A re-computation in the same session is caused by a watcher event or a
        /// write, which must invalidate the read operation even if the metadata is unchanged
        /// (e.g. an edit that keeps the modification time).
        session_recomputations: u32,
    },
    /// The metadata couldn't be read, or doesn't contain a modification time. The read operation
    /// can't be validated with metadata and falls back to [`Completion::session_dependent`].
    Unknown,
}

impl PathStamp {
    /// Classifies the result of a `stat` call.
    pub(crate) fn from_metadata_result(
        result: io::Result<Metadata>,
        session_recomputations: u32,
    ) -> Self {
        let metadata = match result {
            Ok(metadata) => metadata,
            Err(err) if err.kind() == ErrorKind::NotFound => return PathStamp::NotFound,
            Err(_) => return PathStamp::Unknown,
        };
        let Some(modified_nanos) = metadata
            .modified()
            .ok()
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos())
        else {
            return PathStamp::Unknown;
        };
        let file_type = metadata.file_type();
        let kind = if file_type.is_file() {
            PathStampEntryKind::File
        } else if file_type.is_dir() {
            PathStampEntryKind::Directory
        } else if file_type.is_symlink() {
            PathStampEntryKind::Symlink
        } else {
            PathStampEntryKind::Other
        };
        #[cfg(unix)]
        let inode = std::os::unix::fs::MetadataExt::ino(&metadata);
        #[cfg(not(unix))]
        let inode = 0;
        PathStamp::Exists {
            kind,
            modified_nanos,
            size: metadata.len(),
            inode,
            session_recomputations,
        }
    }

    pub(crate) fn is_unknown(&self) -> bool {
        matches!(self, PathStamp::Unknown)
    }
}

/// Counts content reads below one fixture root, so tests can check which read operations were
/// re-executed.
#[cfg(test)]
pub(crate) mod test_content_reads {
    use std::{
        path::{Path, PathBuf},
        sync::Mutex,
    };

    struct Recorder {
        root: PathBuf,
        reads: Vec<PathBuf>,
    }

    static RECORDER: Mutex<Option<Recorder>> = Mutex::new(None);

    pub(crate) struct Guard;

    impl Drop for Guard {
        fn drop(&mut self) {
            *RECORDER.lock().unwrap() = None;
        }
    }

    pub(crate) fn start(root: &Path) -> Guard {
        let mut recorder = RECORDER.lock().unwrap();
        assert!(
            recorder.is_none(),
            "content read recording is already active"
        );
        *recorder = Some(Recorder {
            root: root.to_path_buf(),
            reads: Vec::new(),
        });
        Guard
    }

    pub(crate) fn record(path: &Path) {
        if let Some(recorder) = &mut *RECORDER.lock().unwrap()
            && path.starts_with(&recorder.root)
        {
            recorder.reads.push(path.to_path_buf());
        }
    }

    /// Returns and clears the recorded reads.
    pub(crate) fn take() -> Vec<PathBuf> {
        RECORDER
            .lock()
            .unwrap()
            .as_mut()
            .map(|recorder| std::mem::take(&mut recorder.reads))
            .unwrap_or_default()
    }
}

#[cfg(test)]
struct MtimeOverrideGuard;

#[cfg(test)]
impl Drop for MtimeOverrideGuard {
    fn drop(&mut self) {
        set_mtime_node_modules_override_for_testing(None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_modules_segment() {
        assert!(has_node_modules_segment("node_modules/foo/index.js"));
        assert!(has_node_modules_segment("a/node_modules/foo"));
        assert!(has_node_modules_segment("node_modules"));
        assert!(!has_node_modules_segment("a/my_node_modules/foo"));
        assert!(!has_node_modules_segment("src/index.js"));
        assert!(!has_node_modules_segment(""));
    }

    #[test]
    fn classify_metadata_errors() {
        assert_eq!(
            PathStamp::from_metadata_result(Err(io::Error::from(ErrorKind::NotFound)), 0),
            PathStamp::NotFound
        );
        for kind in [
            ErrorKind::NotADirectory,
            ErrorKind::InvalidFilename,
            ErrorKind::PermissionDenied,
        ] {
            assert_eq!(
                PathStamp::from_metadata_result(Err(io::Error::from(kind)), 0),
                PathStamp::Unknown,
                "{kind:?}"
            );
        }
        assert_eq!(
            PathStamp::from_metadata_result(Err(io::Error::other("boom")), 0),
            PathStamp::Unknown
        );
    }

    #[test]
    fn classify_metadata() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("file");
        std::fs::write(&file, "abc")?;
        let PathStamp::Exists {
            kind,
            size,
            session_recomputations,
            ..
        } = PathStamp::from_metadata_result(std::fs::metadata(&file), 3)
        else {
            panic!("expected an existing file");
        };
        assert_eq!(kind, PathStampEntryKind::File);
        assert_eq!(size, 3);
        assert_eq!(session_recomputations, 3);
        assert!(matches!(
            PathStamp::from_metadata_result(std::fs::metadata(dir.path()), 0),
            PathStamp::Exists {
                kind: PathStampEntryKind::Directory,
                ..
            }
        ));
        Ok(())
    }
}

/// Restores the persistent cache across sessions and checks which read operations re-execute.
#[cfg(all(test, not(miri)))]
mod restore_tests {
    use std::{
        path::{Path, PathBuf},
        sync::Arc,
        time::{Duration, Instant, SystemTime},
    };

    use anyhow::Result;
    use turbo_rcstr::{RcStr, rcstr};
    use turbo_tasks::{ResolvedVc, TurboTasks, Vc};
    use turbo_tasks_backend::{
        BackendOptions, BackingStorageOptions, GitVersionInfo, StorageMode, TurboTasksBackend,
        turbo_backing_storage,
    };

    use super::{
        MtimeOverrideGuard, set_mtime_node_modules_override_for_testing, test_content_reads,
    };
    use crate::{
        DiskFileSystem, FileContent, FileSystem, FileSystemPath, LinkContent, LinkTarget,
        RawDirectoryContent, invalidation::Write,
    };

    #[turbo_tasks::value]
    #[derive(Clone, Debug)]
    struct Snapshot {
        a: Option<String>,
        link: Option<String>,
        dir: Vec<String>,
        missing: bool,
        gone: bool,
        b: Option<String>,
    }

    fn content(content: &FileContent) -> Option<String> {
        match content {
            FileContent::Content(file) => Some(file.content().to_str().unwrap().into_owned()),
            FileContent::NotFound => None,
        }
    }

    #[turbo_tasks::function(operation, root)]
    fn fs_operation(root: RcStr) -> Vc<DiskFileSystem> {
        DiskFileSystem::new(rcstr!("mtime-restore"), Vc::cell(root))
    }

    #[turbo_tasks::function(operation, root)]
    async fn snapshot_operation(fs: ResolvedVc<DiskFileSystem>) -> Result<Vc<Snapshot>> {
        let root = FileSystemPath {
            fs: ResolvedVc::upcast(fs),
            path: rcstr!(""),
        };
        let link = match &*fs.read_link(root.join("node_modules/pkg/link")?).await? {
            LinkContent::Link {
                target: LinkTarget::Relative { raw, .. } | LinkTarget::Absolute { raw, .. },
            } => Some(raw.to_string()),
            _ => None,
        };
        // DETERMINISM: The entry names are sorted below.
        let dir = match &*fs.raw_read_dir(root.join("node_modules/pkg/dir")?).await? {
            RawDirectoryContent::Entries(entries) => {
                let mut names: Vec<String> = entries.keys().map(|name| name.to_string()).collect();
                names.sort();
                names
            }
            RawDirectoryContent::NotFound => Vec::new(),
        };
        Ok(Snapshot {
            a: content(&*fs.read(root.join("node_modules/pkg/a.js")?).await?),
            link,
            dir,
            missing: content(&*fs.read(root.join("node_modules/pkg/missing.js")?).await?).is_some(),
            gone: content(&*fs.read(root.join("node_modules/pkg/gone.js")?).await?).is_some(),
            b: content(&*fs.read(root.join("src/b.js")?).await?),
        }
        .cell())
    }

    fn open_tt(cache: &Path) -> Arc<TurboTasks<TurboTasksBackend>> {
        TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                num_workers: Some(2),
                small_preallocation: true,
                storage_mode: Some(StorageMode::ReadWriteOnShutdown),
                ..Default::default()
            },
            turbo_backing_storage(
                cache,
                &GitVersionInfo {
                    describe: "test-unversioned",
                    dirty: false,
                },
                BackingStorageOptions {
                    is_short_session: true,
                    ..Default::default()
                },
            )
            .unwrap()
            .0,
        ))
    }

    /// Runs a session with the given mode and returns the snapshot and the content reads (relative
    /// to `root`, sorted).
    async fn run_session(cache: &Path, root: &Path, mtime_mode: bool) -> (Snapshot, Vec<String>) {
        set_mtime_node_modules_override_for_testing(Some(mtime_mode));
        test_content_reads::take();
        let tt = open_tt(cache);
        let root_str = RcStr::from(root.to_str().unwrap());
        let snapshot = turbo_tasks::run_once(tt.clone(), async move {
            let fs = fs_operation(root_str)
                .resolve()
                .strongly_consistent()
                .await?;
            Ok((*snapshot_operation(fs).read_strongly_consistent().await?).clone())
        })
        .await
        .unwrap();
        tt.stop_and_wait().await;
        (snapshot, relative_reads(root))
    }

    fn relative_reads(root: &Path) -> Vec<String> {
        let mut reads: Vec<String> = test_content_reads::take()
            .into_iter()
            .map(|path| {
                path.strip_prefix(root)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .replace('\\', "/")
            })
            .collect();
        reads.sort();
        reads.dedup();
        reads
    }

    const ALL_READS: [&str; 6] = [
        "node_modules/pkg/a.js",
        "node_modules/pkg/dir",
        "node_modules/pkg/gone.js",
        "node_modules/pkg/link",
        "node_modules/pkg/missing.js",
        "src/b.js",
    ];

    fn setup() -> Result<(tempfile::TempDir, PathBuf, tempfile::TempDir)> {
        let scratch = tempfile::tempdir()?;
        let root = std::fs::canonicalize(scratch.path())?;
        std::fs::create_dir_all(root.join("node_modules/pkg/dir"))?;
        std::fs::create_dir_all(root.join("src"))?;
        std::fs::write(root.join("node_modules/pkg/a.js"), "a1")?;
        std::fs::write(root.join("node_modules/pkg/gone.js"), "gone")?;
        std::fs::write(root.join("node_modules/pkg/dir/x.js"), "x")?;
        std::fs::write(root.join("src/b.js"), "b1")?;
        #[cfg(unix)]
        std::os::unix::fs::symlink("a.js", root.join("node_modules/pkg/link"))?;
        let cache = tempfile::tempdir()?;
        Ok((scratch, root, cache))
    }

    fn snapshot(a: &str, dir: &[&str], missing: bool, gone: bool) -> Snapshot {
        Snapshot {
            a: Some(a.to_string()),
            link: cfg!(unix).then(|| "a.js".to_string()),
            dir: dir.iter().map(|s| s.to_string()).collect(),
            missing,
            gone,
            b: Some("b1".to_string()),
        }
    }

    /// Sets an explicit modification time, so tests don't depend on filesystem clock granularity.
    /// Works for files and directories.
    fn set_modified(path: &Path, seconds: u64) -> Result<()> {
        let mut options = std::fs::OpenOptions::new();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // `FILE_WRITE_ATTRIBUTES`, and `FILE_FLAG_BACKUP_SEMANTICS`, which is required to open
            // directories.
            options.access_mode(0x100).custom_flags(0x0200_0000);
        }
        #[cfg(not(windows))]
        options.read(true);
        options
            .open(path)?
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds))?;
        Ok(())
    }

    // All scenarios run in one test, as the mode override and the read counter are global.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mtime_mode_restore() -> Result<()> {
        let _override = MtimeOverrideGuard;
        mtime_mode_restore_inner().await
    }

    async fn mtime_mode_restore_inner() -> Result<()> {
        // Default mode: everything is re-read after a restore.
        {
            let (_scratch, root, cache) = setup()?;
            let _reads = test_content_reads::start(&root);
            let (s, reads) = run_session(cache.path(), &root, false).await;
            assert_eq!(s, snapshot("a1", &["x.js"], false, true));
            assert_eq!(reads, ALL_READS);
            let (s, reads) = run_session(cache.path(), &root, false).await;
            assert_eq!(s, snapshot("a1", &["x.js"], false, true));
            assert_eq!(reads, ALL_READS, "default mode re-reads everything");
        }

        // mtime mode
        {
            let (_scratch, root, cache) = setup()?;
            let _reads = test_content_reads::start(&root);
            set_modified(&root.join("node_modules/pkg/a.js"), 1_000)?;
            set_modified(&root.join("node_modules/pkg/dir"), 1_000)?;
            let (s, reads) = run_session(cache.path(), &root, true).await;
            assert_eq!(s, snapshot("a1", &["x.js"], false, true));
            assert_eq!(reads, ALL_READS);

            // Nothing changed: only the path outside of node_modules is re-read.
            let (s, reads) = run_session(cache.path(), &root, true).await;
            assert_eq!(s, snapshot("a1", &["x.js"], false, true));
            assert_eq!(
                reads,
                ["src/b.js"],
                "unchanged node_modules paths aren't re-read"
            );

            // Offline changes are detected.
            std::fs::write(root.join("node_modules/pkg/a.js"), "a22")?;
            set_modified(&root.join("node_modules/pkg/a.js"), 2_000)?;
            std::fs::write(root.join("node_modules/pkg/dir/y.js"), "y")?;
            set_modified(&root.join("node_modules/pkg/dir"), 2_000)?;
            std::fs::write(root.join("node_modules/pkg/missing.js"), "now here")?;
            std::fs::remove_file(root.join("node_modules/pkg/gone.js"))?;
            let (s, reads) = run_session(cache.path(), &root, true).await;
            assert_eq!(s, snapshot("a22", &["x.js", "y.js"], true, false));
            assert_eq!(
                reads,
                [
                    "node_modules/pkg/a.js",
                    "node_modules/pkg/dir",
                    "node_modules/pkg/gone.js",
                    "node_modules/pkg/missing.js",
                    "src/b.js",
                ],
                "changed node_modules paths are re-read, the unchanged link isn't"
            );

            // Disabling the mode re-reads everything.
            let (_, reads) = run_session(cache.path(), &root, false).await;
            assert_eq!(reads, ALL_READS, "disabling the mode invalidates the reads");
            let (_, reads) = run_session(cache.path(), &root, false).await;
            assert_eq!(reads, ALL_READS);
            // Re-enabling it: the first session re-reads everything (the reads were session
            // dependent), the next one only the path outside of node_modules.
            let (_, reads) = run_session(cache.path(), &root, true).await;
            assert_eq!(reads, ALL_READS);
            let (s, reads) = run_session(cache.path(), &root, true).await;
            assert_eq!(s, snapshot("a22", &["x.js", "y.js"], true, false));
            assert_eq!(reads, ["src/b.js"]);
        }

        // Enabling the mode after a session without it, then disabling it after a session with it
        // that didn't re-read anything.
        {
            let (_scratch, root, cache) = setup()?;
            let _reads = test_content_reads::start(&root);
            run_session(cache.path(), &root, true).await;
            let (_, reads) = run_session(cache.path(), &root, true).await;
            assert_eq!(reads, ["src/b.js"]);
            let (_, reads) = run_session(cache.path(), &root, false).await;
            assert_eq!(
                reads, ALL_READS,
                "disabling the mode invalidates restored reads"
            );
        }

        // In-session invalidation after a warm restore, keeping size and mtime.
        {
            let (_scratch, root, cache) = setup()?;
            let _reads = test_content_reads::start(&root);
            let a_path = root.join("node_modules/pkg/a.js");
            set_modified(&a_path, 1_000)?;
            run_session(cache.path(), &root, true).await;

            set_mtime_node_modules_override_for_testing(Some(true));
            let tt = open_tt(cache.path());
            let root_str = RcStr::from(root.to_str().unwrap());
            let session_root = root.clone();
            turbo_tasks::run_once(tt.clone(), async move {
                let fs = fs_operation(root_str)
                    .resolve()
                    .strongly_consistent()
                    .await?;
                let s = snapshot_operation(fs).read_strongly_consistent().await?;
                assert_eq!(s.a.as_deref(), Some("a1"));
                assert_eq!(
                    relative_reads(&session_root),
                    ["src/b.js"],
                    "the warm restore doesn't re-read node_modules"
                );

                std::fs::write(&a_path, "A1")?;
                set_modified(&a_path, 1_000)?;
                fs.await?
                    .invalidate_path_and_children_with_reason([a_path.clone()], |path| Write {
                        path: path.to_string_lossy().into_owned(),
                    });
                let s = snapshot_operation(fs).read_strongly_consistent().await?;
                assert_eq!(s.a.as_deref(), Some("A1"));
                assert!(
                    relative_reads(&session_root).contains(&"node_modules/pkg/a.js".to_string()),
                    "the invalidated restored read is executed again"
                );
                anyhow::Ok(())
            })
            .await?;
            tt.stop_and_wait().await;

            // The stamp of a path that changed in the previous session is re-computed with a
            // different `session_recomputations` value, so the path is re-read once.
            let (s, reads) = run_session(cache.path(), &root, true).await;
            assert_eq!(s.a.as_deref(), Some("A1"));
            assert_eq!(reads, ["node_modules/pkg/a.js", "src/b.js"]);

            // A native watcher event invalidates a read restored from the previous session (via its
            // stamp, as the restored read has no invalidator of its own).
            set_mtime_node_modules_override_for_testing(Some(true));
            let tt = open_tt(cache.path());
            let root_str = RcStr::from(root.to_str().unwrap());
            let a_path = root.join("node_modules/pkg/a.js");
            let session_root = root.clone();
            turbo_tasks::run_once(tt.clone(), async move {
                let fs = fs_operation(root_str)
                    .resolve()
                    .strongly_consistent()
                    .await?;
                fs.await?.start_watching().await?;
                let s = snapshot_operation(fs).read_strongly_consistent().await?;
                assert_eq!(s.a.as_deref(), Some("A1"));
                assert_eq!(relative_reads(&session_root), ["src/b.js"]);

                std::fs::write(&a_path, "watched")?;
                let start = Instant::now();
                loop {
                    let s = snapshot_operation(fs).read_strongly_consistent().await?;
                    if s.a.as_deref() == Some("watched") {
                        break;
                    }
                    assert!(
                        start.elapsed() < Duration::from_secs(10),
                        "the watcher event didn't invalidate the restored read"
                    );
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                fs.await?.stop_watching().await;
                anyhow::Ok(())
            })
            .await?;
            tt.stop_and_wait().await;
        }

        Ok(())
    }
}
