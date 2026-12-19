//! The on-disk [`DiskFileSystem`] implementation and its supporting helpers.

use std::{
    any::Any,
    collections::hash_map::Entry,
    env,
    ffi::OsString,
    fmt::{self, Debug, Formatter},
    future::Future,
    io::{self, BufRead as _, BufWriter, ErrorKind, Write as _},
    mem::take,
    ops::ControlFlow,
    path::{Component, MAIN_SEPARATOR, Path, PathBuf, Prefix},
    sync::{Arc, LazyLock, Weak},
    time::SystemTime,
};

use anyhow::{Context, Result, anyhow};
use async_trait::async_trait;
use bincode::{Decode, Encode};
use futures::FutureExt;
#[cfg(windows)]
use omnipath::WinPathExt;
use rustc_hash::{FxHashMap, FxHashSet};
use tokio::{
    runtime::Handle,
    sync::{RwLock, RwLockReadGuard},
};
use tracing::Instrument;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{
    CapturedEffect, Completion, Effect, EffectBatchValidator, EffectError, EffectExt,
    EffectStateStorage, InvalidationReason, Invalidator, NonLocalValue, OperationVc, ReadRef,
    ResolvedVc, TurboTasksApi, ValueToString, Vc, debug::ValueDebugFormat, turbo_tasks_weak,
    turbobail,
};
use turbo_tasks_hash::{hash_xxh3_hash64, hash_xxh3_hash128};
use turbo_unix_path::{normalize_path, sys_to_unix, unix_to_sys};

#[cfg(windows)]
use crate::windows::{is_link_junction_point, to_verbatim_with_case_folded_disk};
use crate::{
    AnyhowWrapper, CellRope, CompletionWithTimestamps, ComposedFile, DiskFileSystemMap, File,
    FileComparison, FileContent, FileMeta, FileSystem, FileSystemEntryType, FileSystemPath,
    FileSystemPathOption, LinkContent, LinkTarget, Mtime, PersistedFileContent,
    RawDirectoryContent, RawDirectoryEntry, WriteLinkContent, WriteLinkTargetType,
    canonicalized_path_cache::CanonicalizedPathWalkCache,
    casing::{Casing, EntryKind, fold_case},
    completion_with_timestamps::system_time_to_nanos,
    created_dirs::CreatedDirs,
    invalidation::Write,
    invalidator_map::InvalidatorMap,
    mutex_map::MutexMap,
    path_map::OrderedPathMapExt,
    retry::{can_retry, retry_blocking, retry_blocking_custom},
    watcher::{DiskWatcher, DiskWatcherConfig},
};

/// Validate the path, returning the valid path, a modified-but-now-valid path, or bailing with an
/// error.
///
/// The behaviour of the file system changes depending on the OS, and indeed sometimes the FS
/// implementation of the OS itself.
///
/// - On Windows the limit for normal file paths is 260 characters, a holdover from the DOS days,
///   but we use 'verbatim' or 'extended' paths for supported path operations which can be up to
///   32767 characters long.
/// - On macOS, the limit is traditionally 255 characters for the file name and a second limit of
///   1024 for the entire path (verified by running `getconf PATH_MAX /`).
/// - On Linux, the limit differs between kernel (and by extension, distro) and filesystem. On most
///   common file systems (e.g. ext4, btrfs, and xfs), individual file names can be up to 255 bytes
///   with no hard limit on total path length. [Some legacy POSIX APIs are restricted to the
///   `PATH_MAX` value of 4096 bytes in `limits.h`, but most applications support longer
///   paths][PATH_MAX].
///
/// For more details, refer to <https://en.wikipedia.org/wiki/Comparison_of_file_systems#Limits>.
///
/// Realistically, the output path lengths will be the same across all platforms, so we need to set
/// a conservative limit and be particular about when we decide to bump it. Here we have opted for
/// 255 characters, because it is the shortest of the three options.
///
/// [PATH_MAX]: https://eklitzke.org/path-max-is-tricky
pub fn validate_path_length(path: &Path) -> io::Result<()> {
    fn error(name_or_path: &str, len: usize, limit: usize) -> io::Error {
        io::Error::new(
            io::ErrorKind::InvalidFilename,
            format!("file {name_or_path} is too long ({len}) exceeds filesystem limit of {limit}"),
        )
    }
    if cfg!(windows) {
        // We always use verbatim paths internally in turbo-tasks-fs
        debug_assert!(
            matches!(
                path.components().next(),
                Some(std::path::Component::Prefix(prefix)) if prefix.kind().is_verbatim()
            ),
            "expected a verbatim path, got {path:?}",
        );

        // We subtract a 100-character safety margin from the real value because:
        // > The maximum path of 32,767 characters is approximate, because the "\\?\" prefix may
        // > be expanded to a longer string by the system at run time, and this expansion
        // > applies to the total length.
        const MAX_VERBATIM_PATH_LENGTH_WINDOWS: usize = 32_767 - 100;
        let len = path.as_os_str().len();
        if len > MAX_VERBATIM_PATH_LENGTH_WINDOWS {
            return Err(error("path", len, MAX_VERBATIM_PATH_LENGTH_WINDOWS));
        }
    }

    if cfg!(unix) {
        /// here we are only going to check if the total length exceeds, or the last segment
        /// exceeds. This heuristic is primarily to avoid long file names, and it makes the
        /// operation much cheaper.
        const MAX_FILE_NAME_LENGTH_UNIX: usize = 255;

        // just check the last segment (file name), assume parent directories must've already
        // been constructed successfully
        let name_len = path
            .file_name()
            .map(|n| n.as_encoded_bytes().len())
            .unwrap_or(0);
        if name_len > MAX_FILE_NAME_LENGTH_UNIX {
            return Err(error("name", name_len, MAX_FILE_NAME_LENGTH_UNIX));
        }

        // Note: Most popular filesystems on Linux (ext4, btrfs) have no hard limit on total
        // path length. The `PATH_MAX` constant is not enforced on modern systems in glibc or in
        // the kernel. See: https://eklitzke.org/path-max-is-tricky
        if cfg!(target_os = "macos") {
            #[cfg(unix)]
            {
                use std::os::unix::ffi::OsStrExt;
                // macOS reports a limit of 1024, but I (@arlyon) have had issues with paths
                // above 1016 so we subtract a bit to be safe. on most linux distros this is
                // likely a lot larger than 1024, but macOS is *special*
                const MAX_PATH_LENGTH: usize = 1024 - 8;
                let path_len = path.as_os_str().as_bytes().len();
                if path_len > MAX_PATH_LENGTH {
                    return Err(error("path", path_len, MAX_PATH_LENGTH));
                }
            }
        }
    }

    // unknown platform: skip this check
    Ok(())
}

/// A thin wrapper around [`std::fs::canonicalize`] that returns the result as an [`RcStr`].
///
/// The returned path is in the format [`DiskFileSystem::new`] expects: an absolute,
/// symlink-resolved path (a verbatim/extended `\\?\`-prefixed path on Windows). `path` must already
/// exist on disk. Returns an error if it cannot be canonicalized or is not valid unicode.
pub fn canonicalize_to_rcstr(path: &Path) -> io::Result<RcStr> {
    fs_err::canonicalize(path)?
        .into_string()
        .map(RcStr::from)
        .map_err(|p| {
            io::Error::new(
                ErrorKind::InvalidFilename,
                anyhow!("canonicalized path {p:?} is not valid unicode"),
            )
        })
}

pub(crate) trait ConcurrencyLimitedExt: Future + Sized {
    /// Waits for a permit from `semaphore`, then polls `self` to completion while holding it.
    fn concurrency_limited<'a>(
        self,
        semaphore: &'a tokio::sync::Semaphore,
    ) -> impl Future<Output = Self::Output> + 'a
    where
        Self: 'a;
}

impl<F: Future> ConcurrencyLimitedExt for F {
    fn concurrency_limited<'a>(
        self,
        semaphore: &'a tokio::sync::Semaphore,
    ) -> impl Future<Output = Self::Output> + 'a
    where
        Self: 'a,
    {
        // Combinators instead of an `async fn`: an `async fn` stores `self` twice, once as the
        // captured argument and once as the awaited value, which inflates callers' futures.
        // `then` stores the waiting and running states in one enum, and `map` drops the
        // completed future before the closure releases the permit. `acquire()` isn't polled until
        // the returned future is, and a closed semaphore still runs `self`, as before.
        semaphore.acquire().then(move |permit| {
            self.map(move |output| {
                drop(permit);
                output
            })
        })
    }
}

fn number_env_var(name: &'static str) -> Option<usize> {
    env::var(name)
        .ok()
        .filter(|val| !val.is_empty())
        .map(|val| match val.parse() {
            Ok(n) => n,
            Err(err) => panic!("{name} must be a valid integer: {err}"),
        })
        .filter(|val| *val != 0)
}

fn create_read_semaphore() -> tokio::sync::Semaphore {
    // the semaphore isn't serialized, and we assume the environment variable doesn't change during
    // runtime, so it's okay to access it in this untracked way.
    static TURBO_ENGINE_READ_CONCURRENCY: LazyLock<usize> =
        LazyLock::new(|| number_env_var("TURBO_ENGINE_READ_CONCURRENCY").unwrap_or(64));
    tokio::sync::Semaphore::new(*TURBO_ENGINE_READ_CONCURRENCY)
}

/// The default number of concurrent write operations (file writes, file removals and symlink
/// creations) on platforms other than Linux. On Linux, it's the lower bound of the default, see
/// `linux_default_write_concurrency`.
///
/// Limits on other platforms (e.g. open file limits on macOS, file system metadata contention on
/// NTFS) differ from Linux, so they keep this conservative value until a higher one has been
/// measured there.
const DEFAULT_WRITE_CONCURRENCY: usize = 4;
/// Upper bound of the default write concurrency on Linux.
#[cfg(target_os = "linux")]
const MAX_LINUX_DEFAULT_WRITE_CONCURRENCY: usize = 16;

/// Computes the default number of concurrent write operations on Linux from the available
/// parallelism. Falls back to [`DEFAULT_WRITE_CONCURRENCY`] if the available parallelism can't be
/// determined.
///
/// Write operations run blocking on the calling tokio worker thread (see
/// [`retry_blocking`]), so each permit can keep one worker thread (and one file handle) busy in a
/// syscall. Scaling with the available parallelism lets machines with more cores write the many
/// small output files of a build in parallel, while staying at a small, fixed number of permits on
/// smaller machines.
///
/// The cap bounds the number of file handles and blocked worker threads that writes add. In
/// benchmarks on a 32-thread Linux machine, raising the limit beyond 16 did not make builds faster.
#[cfg(target_os = "linux")]
fn linux_default_write_concurrency(available_parallelism: Option<usize>) -> usize {
    available_parallelism.map_or(DEFAULT_WRITE_CONCURRENCY, |parallelism| {
        parallelism.clamp(
            DEFAULT_WRITE_CONCURRENCY,
            MAX_LINUX_DEFAULT_WRITE_CONCURRENCY,
        )
    })
}

#[cfg(target_os = "linux")]
fn default_write_concurrency() -> usize {
    linux_default_write_concurrency(
        turbo_tasks::parallel::available_parallelism()
            .ok()
            .map(|n| n.get()),
    )
}

#[cfg(not(target_os = "linux"))]
fn default_write_concurrency() -> usize {
    DEFAULT_WRITE_CONCURRENCY
}

fn create_write_semaphore() -> tokio::sync::Semaphore {
    // the semaphore isn't serialized, and we assume the environment variables don't change during
    // runtime, so it's okay to access them in this untracked way.
    static TURBO_ENGINE_WRITE_CONCURRENCY: LazyLock<usize> = LazyLock::new(|| {
        number_env_var("TURBO_ENGINE_WRITE_CONCURRENCY").unwrap_or_else(default_write_concurrency)
    });
    tokio::sync::Semaphore::new(*TURBO_ENGINE_WRITE_CONCURRENCY)
}

#[derive(ValueDebugFormat, NonLocalValue, Encode, Decode)]
pub(crate) struct DiskFileSystemInner {
    pub name: RcStr,
    /// A system path in utf-8 representation. This simplifies serialization/deserialization.
    ///
    /// On Windows, this should use the verbatim/extended (`\\?\`-prefixed) path format. That
    /// format supports paths exceeding the 260 character path limit.
    ///
    /// In the future, we should consider using `Path`/`PathBuf` here. Paths inside of the
    /// `DiskFileSystem` must be valid unicode, but the root path doesn't need to be.
    root: RcStr,
    /// Results of checking prefixes for this root when the filesystem map does not contain it.
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip)]
    root_prefixes: CanonicalizedPathWalkCache,
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip)]
    mutex_map: MutexMap<Arc<PathBuf>>,
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip)]
    pub(crate) invalidator_map: InvalidatorMap,
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip)]
    pub(crate) dir_invalidator_map: InvalidatorMap,
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip)]
    pub(crate) metadata_invalidator_map: InvalidatorMap,
    /// Lock that makes invalidation atomic. It will keep a write lock during
    /// watcher invalidation and a read lock during other operations.
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip)]
    pub(crate) invalidation_lock: RwLock<()>,
    /// Semaphore to limit the maximum number of concurrent file operations.
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip, default = "create_read_semaphore")]
    pub(crate) read_semaphore: tokio::sync::Semaphore,
    /// Semaphore to limit the maximum number of concurrent file operations.
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip, default = "create_write_semaphore")]
    pub(crate) write_semaphore: tokio::sync::Semaphore,

    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    pub(crate) watcher: DiskWatcher,
    /// Root paths that we do not allow access to from this filesystem.
    /// Useful for things like output directories to prevent accidental ouroboros situations.
    denied_paths: Vec<RcStr>,
    /// Used by invalidators when called from a non-turbo-tasks thread, specifically in the fs
    /// watcher.
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip, default = "turbo_tasks_weak")]
    pub(crate) turbo_tasks: Weak<dyn TurboTasksApi>,
    /// Used by invalidators when called from a non-tokio thread, specifically in the fs watcher.
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip, default = "Handle::current")]
    pub(crate) tokio_handle: Handle,
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip)]
    pub(crate) effect_state_storage: EffectStateStorage,
    /// Directories created by write effects of this filesystem in the current session. Writes into
    /// them skip comparing with the existing file, see [`CreatedDirs`].
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip)]
    pub(crate) created_dirs: CreatedDirs,
    /// Keeps the spelling of written paths exact, see [`Casing`].
    #[turbo_tasks(debug_ignore, unsafe_ignore)]
    #[bincode(skip)]
    pub(crate) casing: Casing,
    map: OperationVc<DiskFileSystemMap>,
}

impl DiskFileSystemInner {
    pub(crate) fn root_path(&self) -> &Path {
        Path::new(&*self.root)
    }

    /// Checks if a path is within the denied path
    /// Returns true if the path should be treated as non-existent
    ///
    /// Since denied_paths are guaranteed to be:
    /// - normalized (no ../ traversals)
    /// - using unix separators (/)
    /// - relative to the fs root
    ///
    /// We can efficiently check using string operations
    fn is_path_denied(&self, path: &FileSystemPath) -> bool {
        let path = &path.path;
        self.denied_paths.iter().any(|denied_path| {
            path.starts_with(denied_path.as_str())
                && (path.len() == denied_path.len()
                    || path.as_bytes().get(denied_path.len()) == Some(&b'/'))
        })
    }

    /// registers the path as an invalidator for the current task,
    /// has to be called within a turbo-tasks function
    async fn register_read_invalidator(&self, path: &Arc<PathBuf>) -> Result<()> {
        if let Some(invalidator) = turbo_tasks::get_invalidator() {
            self.invalidator_map.insert(path.clone(), invalidator);
            self.watcher
                .ensure_watched_file(path, self.root_path())
                .await?;
        }
        Ok(())
    }

    /// After an effect writes to a path, invalidate any read tasks tracking that path so they
    /// re-read the updated content. This is necessary because the file watcher may not be active
    /// (e.g., in tests or build-only scenarios).
    fn invalidate_from_write(&self, full_path: &Path) {
        for map in [&self.invalidator_map, &self.metadata_invalidator_map] {
            if let Some(invalidators) = map.lock().unwrap().remove(full_path) {
                let Some(turbo_tasks) = self.turbo_tasks.upgrade() else {
                    return;
                };
                let _guard = self.tokio_handle.enter();
                let reason = Write {
                    path: full_path.to_string_lossy().into_owned(),
                };
                Invalidator::invalidate_all_with_reason(invalidators, &*turbo_tasks, reason);
            }
        }
    }

    /// registers the path as an invalidator for the current task,
    /// has to be called within a turbo-tasks function
    async fn register_dir_invalidator(&self, path: &Arc<PathBuf>) -> Result<()> {
        if let Some(invalidator) = turbo_tasks::get_invalidator() {
            self.dir_invalidator_map.insert(path.clone(), invalidator);
            self.watcher
                .ensure_watched_dir(path, self.root_path())
                .await?;
        }
        Ok(())
    }

    async fn lock_path(&self, full_path: Arc<PathBuf>) -> PathLockGuard<'_> {
        let lock1 = self.invalidation_lock.read().await;
        let lock2 = self.mutex_map.lock(full_path).await;
        PathLockGuard(lock1, lock2)
    }

    pub(crate) fn invalidate(&self) {
        let _span = tracing::info_span!("invalidate filesystem", name = &*self.root).entered();
        self.created_dirs.clear();
        self.casing.clear();
        let Some(turbo_tasks) = self.turbo_tasks.upgrade() else {
            return;
        };
        let _guard = self.tokio_handle.enter();

        let invalidator_map = take(&mut *self.invalidator_map.lock().unwrap());
        let dir_invalidator_map = take(&mut *self.dir_invalidator_map.lock().unwrap());
        let metadata_invalidator_map = take(&mut *self.metadata_invalidator_map.lock().unwrap());
        let invalidators = invalidator_map
            .into_iter()
            .chain(dir_invalidator_map)
            .chain(metadata_invalidator_map)
            .flat_map(|(_, invalidators)| invalidators.into_iter());
        Invalidator::invalidate_all(invalidators, &*turbo_tasks);
    }

    /// Invalidates every tracked file in the filesystem.
    ///
    /// Calls the given `reason` closure to find the [`InvalidationReason`].
    pub(crate) fn invalidate_with_reason<R: InvalidationReason>(
        &self,
        reason: impl Fn(&Path) -> R,
    ) {
        let _span = tracing::info_span!("invalidate filesystem", name = &*self.root).entered();
        self.created_dirs.clear();
        self.casing.clear();
        let Some(turbo_tasks) = self.turbo_tasks.upgrade() else {
            return;
        };
        let _guard = self.tokio_handle.enter();

        let invalidator_map = take(&mut *self.invalidator_map.lock().unwrap());
        let dir_invalidator_map = take(&mut *self.dir_invalidator_map.lock().unwrap());
        let metadata_invalidator_map = take(&mut *self.metadata_invalidator_map.lock().unwrap());
        let path_invalidator_counts = || {
            invalidator_map
                .values()
                .chain(dir_invalidator_map.values())
                .chain(metadata_invalidator_map.values())
                .map(|path_invalidators| path_invalidators.len())
                .filter(|&count| count > 0)
        };
        let mut invalidators = Vec::with_capacity(path_invalidator_counts().sum());
        let mut reasons = Vec::with_capacity(path_invalidator_counts().count());
        for (path, path_invalidators) in invalidator_map
            .into_iter()
            .chain(dir_invalidator_map)
            .chain(metadata_invalidator_map)
        {
            if path_invalidators.is_empty() {
                continue;
            }
            reasons.push(reason(&path));
            invalidators.extend(path_invalidators);
        }
        Invalidator::invalidate_all_with_reasons(invalidators, &*turbo_tasks, reasons);
    }

    /// Invalidates tracked files/directories for `paths` and their children.
    /// Also invalidates tracked directory reads for all parent directories to
    /// account for file creations/deletions under the deferred subtree.
    fn invalidate_path_and_children_with_reason<R: InvalidationReason>(
        &self,
        paths: impl IntoIterator<Item = PathBuf>,
        reason: impl Fn(&Path) -> R,
    ) {
        let _span =
            tracing::info_span!("invalidate filesystem paths", name = &*self.root).entered();
        let Some(turbo_tasks) = self.turbo_tasks.upgrade() else {
            return;
        };
        let _guard = self.tokio_handle.enter();

        let paths = paths.into_iter();
        let path_count = paths.size_hint().0;
        let mut invalidator_map = self.invalidator_map.lock().unwrap();
        let mut dir_invalidator_map = self.dir_invalidator_map.lock().unwrap();
        let mut metadata_invalidator_map = self.metadata_invalidator_map.lock().unwrap();
        let mut invalidators = Vec::with_capacity(path_count);
        let mut reasons = Vec::with_capacity(path_count);
        let mut add = |path: &Path, path_invalidators: FxHashSet<Invalidator>| {
            if !path_invalidators.is_empty() {
                reasons.push(reason(path));
                invalidators.extend(path_invalidators);
            }
        };
        let mut parent_dirs_to_invalidate = FxHashSet::default();

        for path in paths {
            let mut current_parent = path.parent();
            while let Some(parent) = current_parent {
                parent_dirs_to_invalidate.insert(parent.to_path_buf());
                current_parent = parent.parent();
            }

            for (invalidated_path, path_invalidators) in
                invalidator_map.extract_path_with_children(&path)
            {
                add(&invalidated_path, path_invalidators);
            }

            for (invalidated_path, path_invalidators) in
                dir_invalidator_map.extract_path_with_children(&path)
            {
                add(&invalidated_path, path_invalidators);
            }
            for (invalidated_path, path_invalidators) in
                metadata_invalidator_map.extract_path_with_children(&path)
            {
                add(&invalidated_path, path_invalidators);
            }
        }

        for path in parent_dirs_to_invalidate {
            if let Some(path_invalidators) = dir_invalidator_map.remove(path.as_path()) {
                add(&path, path_invalidators);
            }
            if let Some(path_invalidators) = metadata_invalidator_map.remove(path.as_path()) {
                add(&path, path_invalidators);
            }
        }

        drop(invalidator_map);
        drop(dir_invalidator_map);
        drop(metadata_invalidator_map);

        Invalidator::invalidate_all_with_reasons(invalidators, &*turbo_tasks, reasons);
    }
}

/// `DiskFileSystem` carries serializable fields (`name`, `root`,
/// `denied_paths`) inside `DiskFileSystemInner` alongside session-scoped
/// state (the `notify` watcher, invalidator maps, weak `TurboTasksApi`,
/// etc.) This is important to maintain invariants in a session and ensure invalidations work, so we
/// never evict this data.
#[derive(Clone, ValueToString)]
#[value_to_string(self.inner.name)]
#[turbo_tasks::value(cell = "new", eq = "manual", evict = "never")]
pub struct DiskFileSystem {
    pub(crate) inner: Arc<DiskFileSystemInner>,
}

impl DiskFileSystem {
    pub fn name(&self) -> &RcStr {
        &self.inner.name
    }

    pub fn root(&self) -> &RcStr {
        &self.inner.root
    }

    #[cfg(debug_assertions)]
    async fn ensure_path_is_realpath(&self, operation: &str, path: &Path) -> Result<()> {
        if let Ok(realpath) = retry_blocking(|| std::fs::canonicalize(path))
            .instrument(tracing::info_span!("realpath for filesystem read", name = ?path))
            .concurrency_limited(&self.inner.read_semaphore)
            .await
            && realpath != path
        {
            anyhow::bail!(
                "{operation} called with unresolved path {path:?}; resolve it to {realpath:?} \
                 first"
            );
        }
        Ok(())
    }

    /// Track a file consumed by an external reader (for example a compiler subprocess).
    /// Unlike depending on `read()`, this invalidates the calling task for every file event,
    /// including an edit that restores identical bytes. Call before accessing the OS path.
    pub async fn track_file(&self, path: &FileSystemPath) -> Result<()> {
        self.inner
            .register_read_invalidator(&Arc::new(self.to_sys_path_raw(path)))
            .await
    }

    /// Track directory membership consumed by an external reader. Missing directories are
    /// watched through their nearest existing parent, just like ordinary filesystem reads.
    pub async fn track_directory(&self, path: &FileSystemPath) -> Result<()> {
        self.inner
            .register_dir_invalidator(&Arc::new(self.to_sys_path_raw(path)))
            .await
    }

    pub fn invalidate(&self) {
        self.inner.invalidate();
    }

    pub fn invalidate_with_reason<R: InvalidationReason + Clone>(
        &self,
        reason: impl Fn(&Path) -> R + Sync,
    ) {
        self.inner.invalidate_with_reason(reason);
    }

    pub fn invalidate_path_and_children_with_reason<R: InvalidationReason + Clone>(
        &self,
        paths: impl IntoIterator<Item = PathBuf>,
        reason: impl Fn(&Path) -> R + Sync,
    ) {
        self.inner
            .invalidate_path_and_children_with_reason(paths, reason);
    }

    pub async fn start_watching(&self) -> Result<()> {
        DiskWatcher::start_watching(self.inner.clone()).await
    }

    pub async fn stop_watching(&self) {
        self.inner.watcher.stop_watching().await;
    }

    /// Whether this filesystem treats a path as nonexistent under its read policy.
    pub fn is_path_denied(&self, path: &FileSystemPath) -> bool {
        self.inner.is_path_denied(path)
    }

    /// Try to convert [`Path`] to [`FileSystemPath`]. Return `None` if the file path leaves the
    /// filesystem root. If no `relative_to` argument is given, it is assumed that the `sys_path` is
    /// relative to the [`DiskFileSystem`] root.
    ///
    /// Attempts to convert absolute paths to paths relative to the filesystem root, though we only
    /// attempt to do so lexically.
    ///
    /// Assumes `self` is the `DiskFileSystem` contained in `vc_self`. This API is a bit awkward
    /// because:
    /// - [`Path`]/[`PathBuf`] should not be stored in the filesystem cache, so the function cannot
    ///   be a [`turbo_tasks::function`].
    /// - It's a little convenient for this function to be sync.
    pub fn try_from_sys_path(
        &self,
        vc_self: ResolvedVc<DiskFileSystem>,
        sys_path: &Path,
        relative_to: Option<&FileSystemPath>,
    ) -> Option<FileSystemPath> {
        let vc_self = ResolvedVc::upcast(vc_self);

        let relative_sys_path = if sys_path.is_absolute() {
            // Flatten any `..` or `.` components. `normalize_lexically` will return an error if the
            // relative `sys_path` leaves the system root.
            #[cfg(not(windows))]
            let normalized_sys_path = sys_path.normalize_lexically().ok()?;

            // Unlike `std::fs::canonicalize`, this is a purely lexical operation: it does not
            // resolve symlinks or 8.3 short name format.
            #[cfg(windows)]
            let normalized_sys_path = to_verbatim_with_case_folded_disk(sys_path).ok()?;

            normalized_sys_path
                .strip_prefix(self.inner.root_path())
                .ok()?
                .to_owned()
        } else {
            // we always have to prepend and then strip root_sys_path here. Imagine:
            // root_sys_path = "/a/b"
            // sys_path = "../b/c"
            // relative_to = None
            //
            // The resulting path would be "/a/b/c", which is inside the `root_sys_path`, but we can
            // only figure that out if we start from `root_sys_path`.
            let root_sys_path = self.inner.root_path();
            let relative_to_sys_path = if let Some(relative_to) = relative_to {
                debug_assert_eq!(
                    relative_to.fs, vc_self,
                    "`relative_to.fs` must match the current `ResolvedVc<DiskFileSystem>`"
                );
                root_sys_path
                    .join(Path::new(&*unix_to_sys(&relative_to.path)))
                    .join(sys_path)
            } else {
                root_sys_path.join(sys_path)
            };
            relative_to_sys_path
                .normalize_lexically()
                .ok()?
                .strip_prefix(root_sys_path)
                .ok()?
                .to_owned()
        };

        Some(FileSystemPath {
            fs: vc_self,
            path: RcStr::from(sys_to_unix(relative_sys_path.to_str()?)),
        })
    }

    /// Similar to [`try_from_sys_path`], but allows resolving paths that cross roots and may be in
    /// a different [`DiskFileSystem`] linked via the [`DiskFileSystemMap`].
    ///
    /// Unlike [`try_from_sys_path`], this conversion is not entirely lexical, and we may attempt to
    /// canonicalize some segments of an absolute path.
    ///
    /// Crossing roots should generally only happen at symlink boundaries. If you are not
    /// handling a path that was potentially formed by crossing a symlink boundary, you should
    /// prefer [`try_from_sys_path`].
    ///
    /// [`try_from_sys_path`]: DiskFileSystem::try_from_sys_path
    pub async fn try_from_sys_path_across_roots(
        &self,
        vc_self: ResolvedVc<DiskFileSystem>,
        sys_path: &Path,
        relative_to: &FileSystemPath,
    ) -> Result<Option<FileSystemPath>> {
        // The non-lexical fallback is an untracked read of state the watcher can't see (outside
        // the filesystem root), and is not portable across machines, hence it is
        // `session_dependent`. That also makes it okay to take a system path as a task input, as
        // the result is never reused across sessions.
        #[turbo_tasks::function(fs, session_dependent)]
        async fn slow_non_lexical(
            vc_self: ResolvedVc<DiskFileSystem>,
            absolute_path: RcStr,
        ) -> Result<Vc<FileSystemPathOption>> {
            let this = vc_self.await?;
            let absolute_path = Path::new(&*absolute_path);
            let path = this
                .resolve_path_ancestry_slow_path(vc_self, absolute_path)
                .await?;
            Ok(Vc::cell(path))
        }

        debug_assert_eq!(
            relative_to.fs,
            ResolvedVc::upcast(vc_self),
            "`relative_to` must be in the current disk filesystem"
        );

        if let Some(path) = self.try_from_sys_path(vc_self, sys_path, Some(relative_to)) {
            return Ok(Some(path));
        }

        let absolute_path = self
            .to_sys_path_raw(relative_to)
            .join(sys_path)
            .normalize_lexically()?;
        let Some(absolute_path) = absolute_path.to_str() else {
            return Ok(None);
        };
        slow_non_lexical(*vc_self, RcStr::from(absolute_path))
            .owned()
            .await
    }

    /// Returns the path as a system [`PathBuf`]. Similar to [`DiskFileSystem::to_sys_path`], but
    /// keeps the internal representation as-is.
    ///
    ///
    /// On Windows this returns the verbatim/extended (`\\?\`-prefixed) path format used internally,
    /// which supports paths exceeding the 260 character path limit. Use this for internal
    /// filesystem operations and for comparisons against other internal paths, such as the keys of
    /// the invalidator maps used by [`Self::invalidate_path_and_children_with_reason`]. For a path
    /// handed to external consumers, prefer [`Self::to_sys_path`].
    ///
    /// On non-Windows platforms this is identical to [`Self::to_sys_path`].
    pub fn to_sys_path_raw(&self, fs_path: &FileSystemPath) -> PathBuf {
        let sys_root = self.inner.root_path();
        if fs_path.path.is_empty() {
            sys_root.to_path_buf()
        } else {
            sys_root.join(&*unix_to_sys(&fs_path.path))
        }
    }

    /// Returns the path as a system [`PathBuf`].
    ///
    /// As a general rule, system paths should not be stored inside turbo-task cells, or passed
    /// inside [`turbo_tasks::TaskInput`]s as they are not valid after serialization.
    ///
    /// On Windows, this will attempt to convert the internal verbatim/extended path representation
    /// to a more-compatible win32 path, but may return a verbatim path if that conversion fails.
    pub fn to_sys_path(&self, fs_path: &FileSystemPath) -> PathBuf {
        let sys_path = self.to_sys_path_raw(fs_path);

        #[cfg(windows)]
        return sys_path.to_winuser_path().unwrap_or(sys_path);
        #[cfg(not(windows))]
        return sys_path;
    }

    /// Resolves an absolute path into this filesystem or another configured filesystem by
    /// canonicalizing successive prefixes as needed. For performance reasons, the caller should
    /// attempt to perform lexical prefix stripping against the current root before calling this
    /// method.
    ///
    /// Returns [`None`] if the path never reaches a filesystem root, an ancestor can't be
    /// canonicalized, or the first matching prefix lands inside the root.
    ///
    /// In some cases that absolute path may contain symlinks, different capitalization, or Windows
    /// 8.3 short paths. Resolving this requires performing untracked IO outside of the filesystem
    /// root, where we have no filesystem watcher configured. This is mostly okay as we assume the
    /// [`DiskFileSystem`] root is stable.
    ///
    /// A prefix that first lands inside the root may have followed an internal symlink through
    /// untracked IO. Only an exact root match is valid; leave the remaining path untouched.
    async fn resolve_path_ancestry_slow_path(
        &self,
        vc_self: ResolvedVc<Self>,
        target_sys_path: &Path,
    ) -> Result<Option<FileSystemPath>> {
        // Assumption: The map only changes across process restarts, and the map is updated upon
        // process start (e.g. when processing the Turbopack config) before any root tasks depending
        // on this (e.g. building bundled outputs) are alive, so in-memory caches that depend on
        // this value are okay.
        let map = self.inner.map.connect().await?;

        // The fs map could be empty (i.e. this DiskFileSystem doesn't use additional roots), or
        // (less likely) it may not contain the current root (e.g. paths are allowed to navigate out
        // of this root, but not back in).
        //
        // For these cases, try to match against the current root before looking at the map. Use the
        // cache stored on the `DiskFileSystem` instead of the one on the `DiskFileSystemMap`.
        if !map.contains(self.inner.root_path(), vc_self) {
            if let Some(found) = self
                .inner
                .root_prefixes
                .walk_canonicalized_ancestry(target_sys_path, |canonical| {
                    let root_path = self.inner.root_path();
                    if canonical == root_path {
                        ControlFlow::Break(Some(vc_self))
                    } else if canonical.starts_with(root_path) {
                        // Unlikely: We unexpectedly ended up deep *inside* of `root_path`, which
                        // means we did some untracked reads inside of the filesystem root, just
                        // bail out and treat this path as invalid.
                        ControlFlow::Break(None)
                    } else {
                        ControlFlow::Continue(())
                    }
                })
                .await
            {
                return Ok(Some(found));
            }
            if map.is_empty() {
                // don't bother canonicalizing paths again and checking the map if there's no map
                return Ok(None);
            }
        }

        // Less slow path: Lexically compare against the map. The caller of this function should
        // already tried to lexically compare with the current root, but not the full map.
        if let Some(found) = target_sys_path
            .normalize_lexically()
            .ok()
            .and_then(|path| map.lookup_fs_path(&path))
        {
            return Ok(Some(found));
        }

        // Slow path: Try to canonicalize and compare each ancestor against the map.
        Ok(map
            .canonicalized_paths
            .walk_canonicalized_ancestry(target_sys_path, |canonical| {
                let Some(found) = map.lookup_sys_path_suffix(canonical) else {
                    return ControlFlow::Continue(());
                };
                if found.remaining.as_os_str().is_empty() {
                    ControlFlow::Break(Some(found.fs))
                } else {
                    ControlFlow::Break(None)
                }
            })
            .await)
    }
}

#[allow(dead_code, reason = "we need to hold onto the locks")]
struct PathLockGuard<'a>(
    #[allow(dead_code)] RwLockReadGuard<'a, ()>,
    #[allow(dead_code)] crate::mutex_map::MutexMapGuard<'a, Arc<PathBuf>>,
);

pub(crate) fn format_absolute_fs_path(path: &Path, name: &str, root_path: &Path) -> Option<String> {
    if let Ok(rel_path) = path.strip_prefix(root_path) {
        let path = if MAIN_SEPARATOR != '/' {
            let rel_path = rel_path.to_string_lossy().replace(MAIN_SEPARATOR, "/");
            format!("[{name}]/{rel_path}")
        } else {
            format!("[{name}]/{}", rel_path.display())
        };
        Some(path)
    } else {
        None
    }
}

impl DiskFileSystem {
    /// Create a new instance of `DiskFileSystem`.
    ///
    /// `name` is a display name for the filesystem. This should be unique.
    ///
    /// `root` is the [canonicalized][std::fs::canonicalize] root of the filesystem. It should have
    /// a stable [cell identity][`ResolvedVc`] to avoid invalidating every path if the root changes.
    ///
    /// This API does not canonicalize itself, as that requires IO operations (e.g. symlink
    /// resolution) which should (ideally) not be cached.
    pub fn new(name: RcStr, root: Vc<RcStr>) -> Vc<Self> {
        Self::new_internal(
            name,
            root,
            Vec::new(),
            DiskWatcherConfig::default(),
            DiskFileSystemMap::empty(),
        )
    }

    /// An extended version of [`DiskFileSystem::new`].
    ///
    /// `denied_paths` contains normalized Unix-style paths relative to `root` that
    /// [`DiskFileSystem`] will treat as nonexistent, disallowing reads of files in those
    /// directories.
    ///
    /// `watcher_config` controls how filesystem changes are detected and reported. See
    /// [`DiskWatcherConfig`].
    ///
    /// `map` provides other configured filesystems used to resolve symlink targets that leave
    /// this filesystem's root.
    pub fn new_with_options(
        name: RcStr,
        root: Vc<RcStr>,
        denied_paths: Vec<RcStr>,
        watcher_config: DiskWatcherConfig,
        map: OperationVc<DiskFileSystemMap>,
    ) -> Vc<Self> {
        for denied_path in &denied_paths {
            debug_assert!(!denied_path.is_empty(), "denied_path must not be empty");
            debug_assert!(
                normalize_path(denied_path).as_deref() == Some(&**denied_path),
                "denied_path must be normalized: {denied_path:?}"
            );
        }
        Self::new_internal(name, root, denied_paths, watcher_config, map)
    }
}

#[turbo_tasks::value_impl]
impl DiskFileSystem {
    #[turbo_tasks::function]
    async fn new_internal(
        name: RcStr,
        root: Vc<RcStr>,
        denied_paths: Vec<RcStr>,
        watcher_config: DiskWatcherConfig,
        map: OperationVc<DiskFileSystemMap>,
    ) -> Result<Vc<Self>> {
        let root = root.owned().await?;
        let instance = DiskFileSystem {
            inner: Arc::new(DiskFileSystemInner {
                name,
                root,
                root_prefixes: Default::default(),
                mutex_map: Default::default(),
                invalidation_lock: Default::default(),
                invalidator_map: InvalidatorMap::new(),
                dir_invalidator_map: InvalidatorMap::new(),
                metadata_invalidator_map: InvalidatorMap::new(),
                read_semaphore: create_read_semaphore(),
                write_semaphore: create_write_semaphore(),
                watcher: DiskWatcher::new(watcher_config),
                denied_paths,
                turbo_tasks: turbo_tasks_weak(),
                tokio_handle: Handle::current(),
                effect_state_storage: EffectStateStorage::default(),
                created_dirs: CreatedDirs::default(),
                casing: Casing::default(),
                map,
            }),
        };

        Ok(Self::cell(instance))
    }
}

impl Debug for DiskFileSystem {
    fn fmt(&self, f: &mut Formatter) -> fmt::Result {
        write!(f, "name: {}, root: {}", self.inner.name, self.inner.root)
    }
}

/// Post-capture effect of [`FileSystem::write_link`] (session-only plain struct). Defined at the
/// module level, so that it can be recognized when inspecting captured effects (see
/// [`crate::clear`]).
#[derive(NonLocalValue, Clone)]
pub(crate) struct CapturedWriteLinkEffect {
    pub(crate) full_path: Arc<PathBuf>,
    pub(crate) inner: Arc<DiskFileSystemInner>,
    content: Option<(Arc<PathBuf>, WriteLinkTargetType)>,
    content_hash: u128,
}

#[async_trait]
impl CapturedEffect for CapturedWriteLinkEffect {
    fn key(&self) -> Box<[u8]> {
        self.full_path.as_os_str().as_encoded_bytes().into()
    }

    fn value_hash(&self) -> u128 {
        self.content_hash
    }

    async fn apply(&self) -> Result<(), turbo_tasks::ApplyError> {
        let body = self
            .content
            .as_ref()
            .map(|content| async || self.apply_inner(content).await.map_err(AnyhowWrapper::from));
        let key = self.key();
        // When the effect state shows that the write is skipped, there is nothing to check.
        let check = || {
            self.content.is_some()
                && !self
                    .inner
                    .effect_state_storage
                    .matches_applied(&key, self.content_hash)
        };
        self.inner
            .casing
            .apply_write(&self.inner, &self.full_path, EntryKind::Link, check, || {
                self.inner
                    .effect_state_storage
                    .run_apply::<AnyhowWrapper, _, _>(key.clone(), self.content_hash, body)
            })
            .await
    }

    fn batch_validator(&self) -> Option<Arc<dyn EffectBatchValidator>> {
        Some(self.inner.clone())
    }
}

impl CapturedWriteLinkEffect {
    async fn apply_inner(
        &self,
        target: &(Arc<PathBuf>, WriteLinkTargetType),
    ) -> anyhow::Result<()> {
        let full_path = self.full_path.clone();

        #[cfg(test)]
        self.inner
            .casing
            .test_hooks
            .pause_at_write(&full_path)
            .await;
        let _lock = self.inner.lock_path(full_path.clone()).await;

        let (target, target_type) = target;
        #[cfg(windows)]
        let is_directory = matches!(target_type, WriteLinkTargetType::DirectoryOrJunctionPoint);
        #[cfg(not(windows))]
        let _ = target_type;

        let old_content = retry_blocking(|| std::fs::read_link(&**full_path))
            .instrument(tracing::info_span!("read symlink before write", name = ?full_path))
            .concurrency_limited(&self.inner.read_semaphore)
            .await
            .ok();
        let is_equal = old_content.as_deref() == Some(&**target);
        #[cfg(windows)]
        let is_equal = is_equal && is_link_junction_point(&full_path).ok() == Some(is_directory);
        if is_equal {
            return Ok(());
        }

        #[derive(thiserror::Error, Debug)]
        #[error("{msg}: {source}")]
        struct SymlinkCreationError {
            msg: &'static str,
            #[source]
            source: io::Error,
        }

        let mut missing_parent_dir = false;
        let mut has_old_content = old_content.is_some();
        let mut try_create_link = || {
            if missing_parent_dir && let Some(parent) = full_path.parent() {
                std::fs::create_dir_all(parent).map_err(|err| SymlinkCreationError {
                    msg: "failed to create directory",
                    source: err,
                })?;
                missing_parent_dir = false;
            }
            if has_old_content {
                // Remove existing symlink before creating a new one. On Unix,
                // symlink(2) fails with EEXIST if the link already exists instead
                // of overwriting it. Windows has similar behavior with junction
                // points.
                remove_symbolic_link_dir_helper(&full_path).map_err(|err| {
                    SymlinkCreationError {
                        msg: "removal of existing symbolic link or junction point failed",
                        source: err,
                    }
                })?;
                has_old_content = false;
            }
            #[cfg(all(not(windows), not(target_os = "wasi")))]
            let io_result = std::os::unix::fs::symlink(&**target, &**full_path);
            #[cfg(target_os = "wasi")]
            let io_result = std::os::wasi::fs::symlink_path(&**target, &**full_path);
            #[cfg(windows)]
            let io_result = if is_directory {
                std::os::windows::fs::junction_point(&**target, &**full_path)
            } else {
                std::os::windows::fs::symlink_file(&**target, &**full_path)
            };
            io_result.map_err(|err| {
                match err.kind() {
                    ErrorKind::NotFound => {
                        // create the parent dirs in the next attempt
                        missing_parent_dir = true;
                    }
                    ErrorKind::AlreadyExists => {
                        // try to remove the symlink on the next attempt
                        has_old_content = true;
                    }
                    _ => {}
                }
                SymlinkCreationError {
                    msg: "creation of a new symbolic link or junction point failed",
                    source: err,
                }
            })
        };
        fn can_retry_link(err: &SymlinkCreationError) -> bool {
            matches!(
                err.source.kind(),
                ErrorKind::NotFound | ErrorKind::AlreadyExists
            ) || can_retry(&err.source)
        }
        let err_context = || {
            #[cfg(not(windows))]
            let message =
                format!("failed to create symlink at {full_path:?} pointing to {target:?}");
            #[cfg(windows)]
            let message = if is_directory {
                format!("failed to create junction point at {full_path:?} pointing to {target:?}")
            } else {
                format!(
                    "failed to create symlink at {full_path:?} pointing to \
                     {target:?}\n\
                    (Note: creating file symlinks on Windows require developer \
                     mode or admin permissions: \
                     https://learn.microsoft.com/en-us/windows/advanced-settings/developer-mode)",
                )
            };
            message
        };
        let mut removed_conflicting_entry = false;
        loop {
            let result = retry_blocking_custom(&mut try_create_link, can_retry_link)
                .instrument(tracing::info_span!(
                    "write symlink",
                    name = ?full_path,
                    target = ?target,
                ))
                .concurrency_limited(&self.inner.write_semaphore)
                .await;
            match result {
                Ok(()) => break,
                // An entry of a different type might be in the way, e.g. a directory at the
                // path, or a file at the path of a parent directory: remove it and try once more.
                Err(_)
                    if !removed_conflicting_entry
                        && remove_conflicting_entry_of(&self.inner, &full_path).is_ok() =>
                {
                    removed_conflicting_entry = true;
                }
                Err(err) => return Err(err).with_context(err_context),
            }
        }
        self.inner
            .casing
            .record_written(&self.inner, &full_path, EntryKind::Link);

        // Invalidate any read tasks tracking this path so they re-read the new content
        self.inner.invalidate_from_write(&self.full_path);

        Ok(())
    }
}

#[turbo_tasks::value_impl]
impl DiskFileSystem {
    /// Tracks changes relevant to an external stat call, including sizes and timestamps.
    /// This registers dependencies; it does not return stat results. `metadata()` returns
    /// `FileMeta`, which omits sizes and timestamps. Metadata-only changes must invalidate stat
    /// calls without invalidating ordinary content reads.
    ///
    /// The caller must resolve symlinks, including parent directories, before calling this.
    #[turbo_tasks::function(fs, session_dependent)]
    pub async fn full_metadata(&self, fs_path: FileSystemPath) -> Result<Vc<Completion>> {
        if self.inner.is_path_denied(&fs_path) {
            turbobail!("Cannot track metadata from denied path: {fs_path}");
        }
        let full_path = Arc::new(self.to_sys_path_raw(&fs_path));
        if let Some(invalidator) = turbo_tasks::get_invalidator() {
            self.inner
                .metadata_invalidator_map
                .insert(full_path.clone(), invalidator);
            let entry_type = *fs_path.get_type().await?;
            debug_assert!(
                !matches!(entry_type, FileSystemEntryType::Symlink),
                "full_metadata requires a path with symlinks already resolved"
            );
            if !fs_path.is_root() {
                self.inner
                    .watcher
                    .ensure_watched_file(&full_path, self.inner.root_path())
                    .await?;
            }
            if matches!(entry_type, FileSystemEntryType::Directory) {
                self.inner
                    .watcher
                    .ensure_watched_dir(&full_path, self.inner.root_path())
                    .await?;
            }
        }
        Ok(Completion::new())
    }
}

/// Reads the modification time of `path`. A missing file is reported as `NotFound` without an
/// ancestor modification time. Errors other than "not found" mean the file might have changed at
/// any point.
async fn stat_mtime(inner: &DiskFileSystemInner, path: &Path) -> Mtime {
    let metadata = retry_blocking(|| std::fs::metadata(path))
        .instrument(tracing::info_span!("stat file", name = ?path))
        .concurrency_limited(&inner.read_semaphore)
        .await;
    match metadata {
        Ok(metadata) => metadata.modified().map_or(Mtime::Unknown, |mtime| {
            Mtime::Known(system_time_to_nanos(mtime))
        }),
        Err(err) if err.kind() == ErrorKind::NotFound => Mtime::NotFound {
            ancestor_mtime: None,
        },
        Err(_) => Mtime::Unknown,
    }
}

#[turbo_tasks::value_impl]
impl FileSystem for DiskFileSystem {
    #[turbo_tasks::function(fs, session_dependent)]
    async fn read(&self, fs_path: FileSystemPath) -> Result<Vc<FileContent>> {
        // Check if path is denied - if so, treat as NotFound
        if self.inner.is_path_denied(&fs_path) {
            return Ok(FileContent::NotFound.cell());
        }
        let full_path = Arc::new(self.to_sys_path_raw(&fs_path));

        self.inner.register_read_invalidator(&full_path).await?;

        let _lock = self.inner.lock_path(full_path.clone()).await;
        let content = match retry_blocking(|| File::from_path(&full_path))
            .instrument(tracing::info_span!("read file", name = ?full_path))
            .concurrency_limited(&self.inner.read_semaphore)
            .await
        {
            Ok(file) => {
                #[cfg(debug_assertions)]
                self.ensure_path_is_realpath("read_file", &full_path)
                    .await?;
                FileContent::new(file)
            }
            Err(e) if e.kind() == ErrorKind::NotFound || e.kind() == ErrorKind::InvalidFilename => {
                FileContent::NotFound
            }
            // ast-grep-ignore: no-context-format
            Err(e) => return Err(anyhow!(e).context(format!("reading file {full_path:?}"))),
        };
        Ok(content.cell())
    }

    #[turbo_tasks::function(fs, session_dependent)]
    async fn raw_read_dir(&self, fs_path: FileSystemPath) -> Result<Vc<RawDirectoryContent>> {
        // Check if directory itself is denied - if so, treat as NotFound
        if self.inner.is_path_denied(&fs_path) {
            return Ok(RawDirectoryContent::not_found());
        }
        let full_path = Arc::new(self.to_sys_path_raw(&fs_path));

        self.inner.register_dir_invalidator(&full_path).await?;

        // we use the sync std function here as it's a lot faster (600%) in node-file-trace
        let read_dir = match retry_blocking(|| std::fs::read_dir(&*full_path))
            .instrument(tracing::info_span!("read directory", name = ?full_path))
            .concurrency_limited(&self.inner.read_semaphore)
            .await
        {
            Ok(dir) => {
                #[cfg(debug_assertions)]
                self.ensure_path_is_realpath("read_dir", &full_path).await?;
                dir
            }
            Err(e)
                if e.kind() == ErrorKind::NotFound
                    || e.kind() == ErrorKind::NotADirectory
                    || e.kind() == ErrorKind::InvalidFilename =>
            {
                return Ok(RawDirectoryContent::not_found());
            }
            Err(e) => {
                // ast-grep-ignore: no-context-format
                return Err(anyhow!(e).context(format!("reading dir {full_path:?}")));
            }
        };
        let dir_path = fs_path.path.as_str();
        let denied_entries: FxHashSet<&str> = self
            .inner
            .denied_paths
            .iter()
            .filter_map(|denied_path| {
                // If we have a denied path, we need to see if the current directory is a prefix of
                // the denied path meaning that it is possible that some directory entry needs to be
                // filtered. we do this first to avoid string manipulation on every
                // iteration of the directory entries. So while expanding `foo/bar`,
                // if `foo/bar/baz` is denied, we filter out `baz`.
                // But if foo/bar/baz/qux is denied we don't filter anything from this level.
                if denied_path.starts_with(dir_path) {
                    let denied_path_suffix =
                        if denied_path.as_bytes().get(dir_path.len()) == Some(&b'/') {
                            Some(&denied_path[dir_path.len() + 1..])
                        } else if dir_path.is_empty() {
                            Some(denied_path.as_str())
                        } else {
                            None
                        };
                    // if the suffix is `foo/bar` we cannot filter foo from this level
                    denied_path_suffix.filter(|s| !s.contains('/'))
                } else {
                    None
                }
            })
            .collect();

        let entries = read_dir
            .filter_map(|r| {
                let e = match r {
                    Ok(e) => e,
                    Err(err) => return Some(Err(err.into())),
                };

                // we filter out any non unicode names
                let file_name = RcStr::from(e.file_name().to_str()?);
                // Filter out denied entries
                if denied_entries.contains(file_name.as_str()) {
                    return None;
                }

                let entry = match e.file_type() {
                    Ok(t) if t.is_file() => RawDirectoryEntry::File,
                    Ok(t) if t.is_dir() => RawDirectoryEntry::Directory,
                    Ok(t) if t.is_symlink() => RawDirectoryEntry::Symlink,
                    Ok(_) => RawDirectoryEntry::Other,
                    Err(err) => return Some(Err(err.into())),
                };

                Some(anyhow::Ok((file_name, entry)))
            })
            .collect::<Result<_>>()
            .with_context(|| format!("reading directory item in {full_path:?}"))?;

        Ok(RawDirectoryContent::new(entries))
    }

    #[turbo_tasks::function(fs, session_dependent)]
    async fn read_link(self: ResolvedVc<Self>, fs_path: FileSystemPath) -> Result<Vc<LinkContent>> {
        let this = self.await?;
        let inner = &this.inner;
        if inner.is_path_denied(&fs_path) {
            return Ok(LinkContent::Invalid {
                reason: rcstr!("access to the symlink path is denied"),
            }
            .cell());
        }
        let full_link_path = Arc::new(this.to_sys_path_raw(&fs_path));

        inner.register_read_invalidator(&full_link_path).await?;

        let _lock = inner.lock_path(full_link_path.clone()).await;
        let mut target_sys_path = match retry_blocking(|| std::fs::read_link(&**full_link_path))
            .instrument(tracing::info_span!("read symlink", name = ?full_link_path))
            .concurrency_limited(&inner.read_semaphore)
            .await
        {
            Ok(res) => res,
            Err(err) if err.kind() == ErrorKind::NotFound => {
                return Ok(LinkContent::NotFound.cell());
            }
            Err(err) => {
                return Ok(LinkContent::Invalid {
                    reason: RcStr::from(err.to_string()),
                }
                .cell());
            }
        };

        if cfg!(windows) && target_sys_path.has_root() && !target_sys_path.is_absolute() {
            // On windows, `\foo` has a root but no drive and is not absolute. Just convert it to
            // absolute and treat it like it's absolute.
            let mut absolute_target = inner.root_path().to_path_buf();
            absolute_target.push(target_sys_path);
            target_sys_path = absolute_target;
        }

        let target = if target_sys_path.is_absolute() {
            let raw = RcStr::from(sys_to_unix(target_sys_path.to_string_lossy().as_ref()));
            // First try a cheap, purely lexical conversion of the raw target. `relative_to` is
            // ignored for absolute targets.
            let mut target_fs_path = this.try_from_sys_path(self, &target_sys_path, None);

            // If that failed, the target may just be spelled differently than our canonicalized
            // filesystem root (e.g. case insensitive filesystem, a Windows 8.3 short name, or a
            // symlink in the path). This performs session-dependent IO to resolve the fs root
            // path.
            if target_fs_path.is_none() {
                target_fs_path = this
                    .resolve_path_ancestry_slow_path(self, &target_sys_path)
                    .await?;
            }

            let Some(target_fs_path) = target_fs_path else {
                // The target leaves the filesystem root (or is a dangling link whose parent
                // directory couldn't be canonicalized).
                return Ok(LinkContent::Invalid {
                    reason: rcstr!(
                        "the symlink target leaves the filesystem root or its parent directory \
                         could not be resolved"
                    ),
                }
                .cell());
            };
            // Rewrite from the sys root to the DiskFileSystem root.
            LinkTarget::Absolute {
                raw,
                resolved: target_fs_path,
            }
        } else {
            if cfg!(windows)
                && let Some(Component::Prefix(target_prefix)) = target_sys_path.components().next()
            {
                // Edge case: Windows supports relative file paths with a prefixed disk, e.g.
                // `C:foo`. These only make sense when the drive letter matches the
                // DiskFileSystem root. If it matches, we can safely strip it.
                let Prefix::Disk(target_drive) = target_prefix.kind() else {
                    unreachable!(
                        "path is relative, but contains a prefix that should form an absolute path"
                    );
                };
                let root_drive = match inner.root_path().components().next() {
                    Some(Component::Prefix(root_prefix)) => match root_prefix.kind() {
                        Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => Some(drive),
                        _ => None,
                    },
                    _ => None,
                };
                if root_drive
                    .is_none_or(|root_drive| !target_drive.eq_ignore_ascii_case(&root_drive))
                {
                    return Ok(LinkContent::Invalid {
                        reason: rcstr!(
                            "the symlink target uses a different drive than the filesystem root"
                        ),
                    }
                    .cell());
                }

                target_sys_path = target_sys_path.components().skip(1).collect();
            }

            // The raw value read from the link, converted to a unix-style format. A relative
            // target is resolved against the directory *containing* the link, not the link itself.
            let Some(target_str) = target_sys_path.to_str() else {
                return Ok(LinkContent::Invalid {
                    reason: RcStr::from(format!(
                        "the symlink target {target_sys_path:?} is not valid unicode"
                    )),
                }
                .cell());
            };
            let raw = RcStr::from(sys_to_unix(target_str));

            // If the relative target steps above the root, resolve its absolute system path
            // against this filesystem and the other configured roots.
            let resolved = if let Some(resolved) = fs_path.parent().try_join(&raw) {
                resolved
            } else {
                let absolute_target = this
                    .to_sys_path_raw(&fs_path.parent())
                    .join(&target_sys_path)
                    .normalize_lexically()
                    .ok();
                let Some(resolved) = (match absolute_target {
                    Some(path) => this.resolve_path_ancestry_slow_path(self, &path).await?,
                    None => None,
                }) else {
                    return Ok(LinkContent::Invalid {
                        reason: rcstr!("the symlink target leaves the configured filesystem roots"),
                    }
                    .cell());
                };
                resolved
            };
            LinkTarget::Relative { raw, resolved }
        };

        Ok(LinkContent::Link { target }.cell())
    }

    #[turbo_tasks::function(fs, session_dependent)]
    async fn is_junction_point(&self, fs_path: FileSystemPath) -> Result<Vc<bool>> {
        #[cfg(windows)]
        {
            if self.inner.is_path_denied(&fs_path) {
                return Ok(Vc::cell(false));
            }
            let full_path = Arc::new(self.to_sys_path_raw(&fs_path));
            self.inner.register_read_invalidator(&full_path).await?;

            let _lock = self.inner.lock_path(full_path.clone()).await;
            let is_junction_point = retry_blocking(|| is_link_junction_point(&full_path))
                .instrument(tracing::info_span!("read junction point", name = ?full_path))
                .concurrency_limited(&self.inner.read_semaphore)
                .await
                .with_context(|| format!("checking junction point {full_path:?}"))?;
            Ok(Vc::cell(is_junction_point))
        }
        #[cfg(not(windows))]
        {
            let _ = fs_path;
            Ok(Vc::cell(false))
        }
    }

    #[turbo_tasks::function(fs)]
    async fn write(
        self: ResolvedVc<Self>,
        fs_path: FileSystemPath,
        content: ResolvedVc<FileContent>,
    ) -> Result<()> {
        // Never read `content` here: `FileContent` uses `serialization = "hash"`, so after a
        // cache restore its value isn't available and reading it would re-execute its producer
        // (and everything it depends on). `prepare_write` reads it instead; its output is
        // persisted, so a rerun of this task (e.g. after the project moved) reuses it.
        declare_write(self, fs_path, prepare_write(*content)).await
    }

    #[turbo_tasks::function(fs)]
    async fn write_composed(
        self: ResolvedVc<Self>,
        fs_path: FileSystemPath,
        content: ResolvedVc<ComposedFile>,
    ) -> Result<()> {
        // Like `write`, the content is only read in `prepare_composed_write`.
        declare_write(self, fs_path, prepare_composed_write(*content)).await
    }

    #[turbo_tasks::function(fs)]
    async fn write_link(
        self: ResolvedVc<Self>,
        fs_path: FileSystemPath,
        target: ResolvedVc<WriteLinkContent>,
    ) -> Result<()> {
        // You might be tempted to use `session_dependent` here, but we purely declare a side
        // effect and does not need to be re-executed in the next session. All side effects are
        // re-executed in general.

        let this = self.await?;
        // Check if path is denied - if so, return an error
        if this.inner.is_path_denied(&fs_path) {
            turbobail!("Cannot write link to denied path: {fs_path}");
        }
        let full_path = Arc::new(this.to_sys_path_raw(&fs_path));

        validate_path_length(&full_path)?;

        let content = target.await?;

        let target_fs = ResolvedVc::try_downcast_type::<DiskFileSystem>(content.target.fs)
            .context("link target must use a disk filesystem")?
            .await?;
        let target_abs_sys_path = target_fs.to_sys_path_raw(&content.target);
        let target_type = content.target_type.clone();
        let is_directory = matches!(target_type, WriteLinkTargetType::DirectoryOrJunctionPoint);
        // Prefer to write relative links.
        //
        // Windows: Junction points require absolute paths. `pathdiff` may return an absolute path
        // if paths cross drives.
        let target_sys_path = if cfg!(windows) && is_directory {
            None
        } else {
            full_path
                .parent()
                .and_then(|parent| pathdiff::diff_paths(&target_abs_sys_path, parent))
        };
        let target_sys_path = match target_sys_path {
            Some(target_sys_path) if target_sys_path.as_os_str().is_empty() => PathBuf::from("."),
            Some(target_sys_path) => target_sys_path,
            None => target_abs_sys_path,
        };
        let target_sys_path = Arc::new(target_sys_path);
        let content_hash =
            hash_xxh3_hash128((target_sys_path.as_os_str().as_encoded_bytes(), &target_type));

        #[turbo_tasks::value(eq = "manual", cell = "new")]
        struct WriteLinkEffect {
            fs: ResolvedVc<DiskFileSystem>,
            full_path: Arc<PathBuf>,
            target_sys_path: Arc<PathBuf>,
            target_type: WriteLinkTargetType,
            #[bincode(fixint)]
            content_hash: u128,
        }

        #[async_trait]
        #[turbo_tasks::value_impl]
        impl Effect for WriteLinkEffect {
            async fn capture(&self) -> Result<Box<dyn CapturedEffect>> {
                // INVALIDATION: a tracked read of this cell occurred in the write effect so if it
                // somehow changes the effect will be re-emitted
                let inner = (*self.fs).untracked().await?.inner.clone();

                // Skip the write entirely if the per-key effect state already records
                // `Applied { value_hash }` matching our hash. See `WriteEffect::capture`.
                let key_bytes = self.full_path.as_os_str().as_encoded_bytes();
                let content = if inner
                    .effect_state_storage
                    .matches_applied(key_bytes, self.content_hash)
                {
                    None
                } else {
                    Some((self.target_sys_path.clone(), self.target_type.clone()))
                };
                Ok(Box::new(CapturedWriteLinkEffect {
                    full_path: self.full_path.clone(),
                    inner,
                    content,
                    content_hash: self.content_hash,
                }) as Box<dyn CapturedEffect>)
            }
        }

        WriteLinkEffect {
            fs: self,
            full_path,
            target_sys_path,
            target_type,
            content_hash,
        }
        .resolved_cell()
        .emit();
        Ok(())
    }

    #[turbo_tasks::function(fs, session_dependent)]
    async fn metadata(&self, fs_path: FileSystemPath) -> Result<Vc<FileMeta>> {
        let full_path = Arc::new(self.to_sys_path_raw(&fs_path));

        // Check if path is denied - if so, return an error (metadata shouldn't be readable)
        if self.inner.is_path_denied(&fs_path) {
            turbobail!("Cannot read metadata from denied path: {fs_path}");
        }

        self.inner.register_read_invalidator(&full_path).await?;

        let _lock = self.inner.lock_path(full_path.clone()).await;
        let meta = retry_blocking(|| std::fs::metadata(&**full_path))
            .instrument(tracing::info_span!("read metadata", name = ?full_path))
            .concurrency_limited(&self.inner.read_semaphore)
            .await
            .with_context(|| format!("reading metadata for {:?}", full_path))?;

        Ok(FileMeta::cell(meta.into()))
    }

    /// Reports until when a change might have gone unnoticed based on when the tracking observed
    /// the content subscription and the file's modification time (or, for a missing file, the
    /// modification time of its nearest existing ancestor directory).
    ///
    /// This is intentionally not `session_dependent`, and doesn't register its own watcher. File
    /// changes reach it through [`FileSystem::read`], either from a file watcher event or when
    /// [`FileSystem::read`] reads different content after restoring from a persistent cache. A
    /// changed modification time alone (e.g. after a fresh git clone) doesn't invalidate it through
    /// that subscription, and the result doesn't store the modification time.
    #[turbo_tasks::function(fs)]
    async fn track_file_with_timestamps(
        &self,
        fs_path: FileSystemPath,
    ) -> Result<Vc<CompletionWithTimestamps>> {
        if self.inner.is_path_denied(&fs_path) {
            return Ok(CompletionWithTimestamps::new(
                Mtime::NotFound {
                    ancestor_mtime: None,
                },
                system_time_to_nanos(SystemTime::now()),
            )
            .cell());
        }
        // Subscribe to the content. A read error is returned to the caller, like a plain content
        // subscription would. It's not treated as a possible change: a file that can't be read at
        // all would otherwise invalidate its readers again after every re-read.
        fs_path.read().await?;
        // Content changes from this point on invalidate this task. Since `read()` may have been
        // cached, this is an upper bound on when the subscription started.
        let read_timestamp = system_time_to_nanos(SystemTime::now());
        let full_path = self.to_sys_path_raw(&fs_path);
        let mut mtime = stat_mtime(&self.inner, &full_path).await;
        if matches!(mtime, Mtime::NotFound { .. }) {
            // The file might have been deleted after it was read. That changed the modification
            // time of its directory, or of a further ancestor if the directory was deleted as well.
            let root = self.inner.root_path();
            let mut dir = full_path.parent();
            while let Some(current) = dir
                && current.starts_with(root)
            {
                match stat_mtime(&self.inner, current).await {
                    Mtime::Known(ancestor_mtime) => {
                        mtime = Mtime::NotFound {
                            ancestor_mtime: Some(ancestor_mtime),
                        };
                        break;
                    }
                    Mtime::NotFound { .. } => dir = current.parent(),
                    Mtime::Unknown => {
                        mtime = Mtime::Unknown;
                        break;
                    }
                }
            }
        }
        Ok(CompletionWithTimestamps::new(mtime, read_timestamp).cell())
    }
}

pub(crate) fn remove_symbolic_link_dir_helper(path: &Path) -> io::Result<()> {
    let result = if cfg!(windows) {
        // Junction points on Windows are treated as directories, and therefore need
        // `remove_dir`:
        //
        // > `RemoveDirectory` can be used to remove a directory junction. Since the target
        // > directory and its contents will remain accessible through its canonical path, the
        // > target directory itself is not affected by removing a junction which targets it.
        //
        // -- https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-removedirectoryw
        //
        // However, Next 16.1.0 shipped with symlinks, before we switched to junction links on
        // Windows, and `remove_dir` won't work on symlinks. So try to remove it as a directory
        // (junction) first, and then fall back to removing it as a file (symlink).
        std::fs::remove_dir(path).or_else(|err| {
            if err.kind() == ErrorKind::NotADirectory {
                std::fs::remove_file(path)
            } else {
                Err(err)
            }
        })
    } else {
        std::fs::remove_file(path)
    };
    match result {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// Declares the write effect for `fs_path` from a prepared write. Shared by
/// [`DiskFileSystem::write`] and [`DiskFileSystem::write_composed`].
async fn declare_write(
    fs: ResolvedVc<DiskFileSystem>,
    fs_path: FileSystemPath,
    prepared: Vc<PreparedWrite>,
) -> Result<()> {
    let this = fs.await?;
    // You might be tempted to use `session_dependent` here, but `write` purely declares a side
    // effect and does not need to be reexecuted in the next session. All side effects are
    // reexecuted in general.

    // Check if path is denied - if so, return an error
    if this.inner.is_path_denied(&fs_path) {
        turbobail!("Cannot write to denied path: {fs_path}");
    }
    let full_path = this.to_sys_path_raw(&fs_path);

    // Validate the path length here, when the write is requested, so that any error is
    // attributed to the caller rather than surfacing later when the effect is applied.
    validate_path_length(&full_path)?;

    let PreparedWrite {
        content,
        content_hash,
    } = prepared.owned().await?;

    WriteEffect {
        full_path: Arc::new(full_path),
        fs,
        content,
        content_hash,
    }
    .resolved_cell()
    .emit();

    Ok(())
}

/// The content a [`WriteEffect`] writes.
#[derive(Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
enum WriteEffectContent {
    /// Bytes persisted as a whole ([`DiskFileSystem::write`]).
    Flat(ResolvedVc<PersistedFileContent>),
    /// A [`CellRope`] whose bytes are persisted by the cells it references, and the file's meta
    /// ([`DiskFileSystem::write_composed`]).
    Composed {
        rope: ResolvedVc<CellRope>,
        meta: FileMeta,
    },
}

/// What a write declares for a file. See [`prepare_write`] and [`prepare_composed_write`].
#[turbo_tasks::value]
#[derive(Clone)]
struct PreparedWrite {
    content: WriteEffectContent,
    #[bincode(fixint)]
    content_hash: u128,
}

/// Prepares [`DiskFileSystem::write`]'s effect, in its own task so that it is persisted. See the
/// comment in [`DiskFileSystem::write`].
///
/// Flat files are persisted as a whole ([`FileContent::persist`]), so restoring the cache doesn't
/// need to recompute them.
#[turbo_tasks::function]
async fn prepare_write(content: ResolvedVc<FileContent>) -> Result<Vc<PreparedWrite>> {
    let persisted = content.persist().to_resolved().await?;
    let content_hash = hash_xxh3_hash128(&*persisted.await?);
    Ok(PreparedWrite {
        content: WriteEffectContent::Flat(persisted),
        content_hash,
    }
    .cell())
}

/// Prepares [`DiskFileSystem::write_composed`]'s effect, in its own task so that it is persisted.
///
/// Only the [`CellRope`] (inline bytes plus references) and the meta are persisted, because the
/// referenced cells persist the bytes already. Its bytes are read (tracked) to compute the content
/// hash, so the hash follows the referenced cells; they aren't kept. The hash is the one a flat
/// write of the same bytes and meta gets, so switching a path between the two doesn't rewrite an
/// unchanged file, and a meta-only change rewrites it.
#[turbo_tasks::function]
async fn prepare_composed_write(content: ResolvedVc<ComposedFile>) -> Result<Vc<PreparedWrite>> {
    let composed = content.await?;
    let rope = composed.rope();
    let file = composed.file(rope.await?.read().await?);
    let content_hash = composed_content_hash(file);
    Ok(PreparedWrite {
        content: WriteEffectContent::Composed {
            rope,
            meta: composed.meta().clone(),
        },
        content_hash,
    }
    .cell())
}

/// The hash [`DiskFileSystem::write`] computes for `file`, so that composed and flat writes of the
/// same bytes and meta share effect state.
fn composed_content_hash(file: File) -> u128 {
    hash_xxh3_hash128(PersistedFileContent::Content(file))
}

#[turbo_tasks::value(eq = "manual", cell = "new")]
struct WriteEffect {
    full_path: Arc<PathBuf>,
    fs: ResolvedVc<DiskFileSystem>,
    content: WriteEffectContent,
    #[bincode(fixint)]
    content_hash: u128,
}

#[async_trait]
#[turbo_tasks::value_impl]
impl Effect for WriteEffect {
    async fn capture(&self) -> Result<Box<dyn CapturedEffect>> {
        // INVALIDATION: a tracked read of this cell occurred in the write effect so if it
        // somehow changes the effect will be re-emitted
        let inner = (*self.fs).untracked().await?.inner.clone();

        // If the per-key effect state already records `Applied { value_hash }` matching
        // our hash, skip materializing the content (avoids a possible disk read +
        // decompression via the persistent cache). The apply-time state machine will
        // dedup-hit before touching content. If state diverged between this read and
        // apply, `Effects::apply` will fire our producer's invalidator via the Retry
        // pathway and the producer will rerun with a fresh capture.
        let key_bytes: Box<[u8]> = self.full_path.as_os_str().as_encoded_bytes().into();
        let content = if inner
            .effect_state_storage
            .matches_applied(&key_bytes, self.content_hash)
        {
            None
        } else {
            // INVALIDATION: the content cell is already captured via `content_hash`, and
            // we don't want this `capture` to take a tracked dependency on the content
            // cell — that would pin it and defeat the eviction this refactor enables.
            match &self.content {
                WriteEffectContent::Flat(content) => Some((*content).untracked().await?),
                WriteEffectContent::Composed { rope, meta } => {
                    capture_composed(*rope, meta, self.content_hash)
                        .await
                        .map(ReadRef::new_owned)
                }
            }
        };
        Ok(Box::new(CapturedWriteEffect {
            full_path: self.full_path.clone(),
            inner,
            content,
            content_hash: self.content_hash,
        }) as Box<dyn CapturedEffect>)
    }
}

/// Reads a composed write's bytes for [`WriteEffect::capture`]. The captured bytes only live in
/// memory until the effect is applied.
///
/// The referenced cells may have changed since the effect was declared (a `CellRope` points at the
/// cells' *current* values) or may fail to read, e.g. while they are being recomputed. Then the
/// bytes don't match `content_hash` and this returns `None`: no content is captured, so applying
/// the effect takes the `ApplyError::Retry` path, which invalidates the producer. Stale or mixed
/// bytes are never written.
async fn capture_composed(
    rope: ResolvedVc<CellRope>,
    meta: &FileMeta,
    content_hash: u128,
) -> Option<PersistedFileContent> {
    let bytes = async {
        // INVALIDATION: the effect's producer already depends on the rope's content through the
        // tracked read that computed `content_hash`. Stale bytes fail the hash check below and are
        // retried.
        rope.untracked().await?.read_untracked().await
    }
    .await
    .ok()?;
    let file = File::from(bytes).with_meta(meta.clone());
    (composed_content_hash(file.clone()) == content_hash)
        .then(|| PersistedFileContent::Content(file))
}

/// How much a file write buffers before writing to the file, see [`write_file_content`].
const WRITE_BUFFER_SIZE: usize = 64 * 1024;

/// Writes `file`'s bytes to `f`, segment by segment through a [`BufWriter`].
///
/// A composed file (see [`ComposedFile`]) is made of many segments, some of them tiny (the
/// scaffolding between referenced chunk items). The buffer coalesces those into large writes,
/// while segments at least as big as the buffer are written directly, without copying them.
fn write_file_content(file: &File, f: &mut std::fs::File) -> io::Result<()> {
    let mut writer = BufWriter::with_capacity(WRITE_BUFFER_SIZE, f);
    let mut reader = file.read();
    loop {
        let segment = reader.fill_buf()?;
        if segment.is_empty() {
            break;
        }
        let len = segment.len();
        writer.write_all(segment)?;
        reader.consume(len);
    }
    writer.flush()
}

/// Writes `file` to `path` with its permissions.
fn write_file(path: &Path, file: &File) -> io::Result<()> {
    let write = |output: &mut std::fs::File| {
        write_file_content(file, output)?;
        #[cfg(unix)]
        output.set_permissions(file.meta.permissions.into())?;
        Ok(())
    };

    #[cfg(any(unix, windows))]
    if file.meta.atomic_write || file.meta.permissions == crate::Permissions::Executable {
        // Replace the file instead of truncating it, so a concurrent reader sees the previous or
        // the new content but never a partial file, and a running Unix binary can keep using the
        // previous file.
        let mut temporary =
            tempfile::NamedTempFile::new_in(path.parent().ok_or(ErrorKind::InvalidInput)?)?;
        write(temporary.as_file_mut())?;
        return temporary
            .into_temp_path()
            .persist(path)
            .map_err(|error| error.error);
    }

    write(&mut std::fs::File::create(path)?)
}

/// Post-capture effect of [`FileSystem::write`] and [`FileSystem::write_composed`] (session-only
/// plain struct). It can be recognized when inspecting captured effects (see [`crate::clear`]).
#[derive(NonLocalValue, Clone)]
pub(crate) struct CapturedWriteEffect {
    pub(crate) full_path: Arc<PathBuf>,
    pub(crate) inner: Arc<DiskFileSystemInner>,
    content: Option<ReadRef<PersistedFileContent>>,
    content_hash: u128,
}

#[async_trait]
impl CapturedEffect for CapturedWriteEffect {
    fn key(&self) -> Box<[u8]> {
        self.full_path.as_os_str().as_encoded_bytes().into()
    }

    fn value_hash(&self) -> u128 {
        self.content_hash
    }

    async fn apply(&self) -> Result<(), turbo_tasks::ApplyError> {
        let body = self
            .content
            .as_ref()
            .map(|content| async || self.apply_inner(content).await.map_err(AnyhowWrapper::from));
        let key = self.key();
        // Removals keep removing by the requested name. When the effect state shows that the
        // write is skipped, there is nothing to check either.
        let check = || {
            matches!(
                self.content.as_deref(),
                Some(PersistedFileContent::Content(..))
            ) && !self
                .inner
                .effect_state_storage
                .matches_applied(&key, self.content_hash)
        };
        self.inner
            .casing
            .apply_write(
                &self.inner,
                &self.full_path,
                EntryKind::Other,
                check,
                || {
                    self.inner
                        .effect_state_storage
                        .run_apply::<AnyhowWrapper, _, _>(key.clone(), self.content_hash, body)
                },
            )
            .await
    }

    fn batch_validator(&self) -> Option<Arc<dyn EffectBatchValidator>> {
        Some(self.inner.clone())
    }
}

impl CapturedWriteEffect {
    async fn apply_inner(&self, content: &ReadRef<PersistedFileContent>) -> anyhow::Result<()> {
        let full_path = &self.full_path;

        #[cfg(test)]
        self.inner.casing.test_hooks.pause_at_write(full_path).await;
        let _lock = self.inner.lock_path(full_path.clone()).await;

        // Files in a directory that this filesystem created in the current session are
        // normally only written by this filesystem, and then their content differs from
        // `content` (identical writes are deduplicated by the effect state). Skip the
        // comparison there: reading a missing file contends with concurrent file creations
        // in the same directory. See `CreatedDirs`.
        let parent_created_in_session = full_path
            .parent()
            .is_some_and(|parent| self.inner.created_dirs.contains(parent));

        // We perform an untracked comparison here, so that this write is not dependent
        // on a read's Vc<FileContent> (and the memory it holds). Our untracked read can
        // be freed immediately. Given this is an output file, it's unlikely any Turbo
        // code will need to read the file from disk into a Vc<FileContent>, so we're
        // not wasting cycles.
        if !parent_created_in_session {
            let compare = content
                .streaming_compare(full_path)
                .instrument(tracing::info_span!(
                    "read file before write",
                    name = ?full_path,
                ))
                .concurrency_limited(&self.inner.read_semaphore)
                .await;
            match compare {
                Ok(FileComparison::Equal) => return Ok(()),
                Ok(_) => {}
                // Reading fails when an entry of a different type is in the way (e.g. a file at
                // the path of a parent directory). The write below replaces it, or reports the
                // error if it fails as well.
                Err(_) => {}
            }
        }

        match &**content {
            PersistedFileContent::Content(..) => {
                let content = content.clone();

                let mut missing_parent_dir = false;
                let created_dirs = &self.inner.created_dirs;
                let mut do_write = || {
                    if missing_parent_dir && let Some(parent) = full_path.parent() {
                        created_dirs.create_dir_all(parent)?;
                        missing_parent_dir = false;
                    }
                    let PersistedFileContent::Content(file) = &*content else {
                        unreachable!()
                    };
                    write_file(full_path, file).inspect_err(|err| {
                        if err.kind() == ErrorKind::NotFound {
                            // create the parent dirs in the next attempt
                            missing_parent_dir = true;
                        }
                    })?;

                    static WRITE_VERSION: LazyLock<bool> = LazyLock::new(|| {
                        std::env::var_os("TURBO_ENGINE_WRITE_VERSION")
                            .is_some_and(|v| v == "1" || v == "true")
                    });
                    if *WRITE_VERSION {
                        let mut full_path = (**full_path).clone();
                        let hash = hash_xxh3_hash64(file);
                        let orig_ext = full_path.extension();
                        let mut ext = OsString::from(format!("{hash:016x}"));
                        if let Some(orig_ext) = orig_ext {
                            ext.push(".");
                            ext.push(orig_ext);
                        }
                        full_path.set_extension(ext);
                        validate_path_length(&full_path)?;
                        write_file(&full_path, file)?;
                    }
                    Ok::<(), io::Error>(())
                };
                fn can_retry_write(err: &io::Error) -> bool {
                    err.kind() == ErrorKind::NotFound || can_retry(err)
                }
                let mut removed_conflicting_entry = false;
                loop {
                    let result = retry_blocking_custom(&mut do_write, can_retry_write)
                        .instrument(tracing::info_span!("write file", name = ?full_path))
                        .concurrency_limited(&self.inner.write_semaphore)
                        .await;
                    match result {
                        Ok(()) => break,
                        // An entry of a different type might be in the way, e.g. a directory
                        // at the path, or a file at the path of a parent directory: remove it
                        // and try once more.
                        Err(_)
                            if !removed_conflicting_entry
                                && remove_conflicting_entry_of(&self.inner, full_path).is_ok() =>
                        {
                            removed_conflicting_entry = true;
                        }
                        Err(err) => {
                            return Err(err)
                                .with_context(|| format!("failed to write to {full_path:?}"));
                        }
                    }
                }
                self.inner
                    .casing
                    .record_written(&self.inner, full_path, EntryKind::Other);
            }
            PersistedFileContent::NotFound => {
                retry_blocking(|| std::fs::remove_file(&**full_path))
                    .instrument(tracing::info_span!("remove file", name = ?full_path))
                    .concurrency_limited(&self.inner.write_semaphore)
                    .await
                    .or_else(|err| {
                        if err.kind() == ErrorKind::NotFound {
                            Ok(())
                        } else {
                            Err(err)
                        }
                    })
                    .with_context(|| format!("removing {full_path:?} failed"))?;
                #[cfg(test)]
                self.inner
                    .casing
                    .test_hooks
                    .pause_at_removed(full_path)
                    .await;
                self.inner
                    .casing
                    .record_removed_by_name(&self.inner, full_path);
            }
        }

        // Invalidate any read tasks tracking this path so they re-read the new content
        self.inner.invalidate_from_write(&self.full_path);

        Ok(())
    }
}

/// Rejects a batch of write and link effects that requests two spellings of the same path, e.g.
/// `Foo/a.js` and `foo/b.js`: their paths and ancestor directories below the root must not only
/// differ in case. On a case-insensitive file system they can't both be written with their
/// spelling, so this is rejected on every file system.
impl EffectBatchValidator for DiskFileSystemInner {
    fn validate(&self, effects: &[&dyn CapturedEffect]) -> Result<(), Arc<dyn EffectError>> {
        let root = self.root_path();
        // The spellings by case-folded path, with a requested path that contains it.
        let mut spellings: FxHashMap<String, (&Path, &Path)> = FxHashMap::default();
        for effect in effects {
            let effect: &dyn Any = *effect;
            let full_path = if let Some(effect) = effect.downcast_ref::<CapturedWriteEffect>() {
                &effect.full_path
            } else if let Some(effect) = effect.downcast_ref::<CapturedWriteLinkEffect>() {
                &effect.full_path
            } else {
                continue;
            };
            let Ok(relative) = full_path.strip_prefix(root) else {
                continue;
            };
            for path in relative.ancestors() {
                if path.as_os_str().is_empty() {
                    break;
                }
                match spellings.entry(fold_case(path)) {
                    Entry::Vacant(entry) => {
                        entry.insert((path, full_path));
                    }
                    // The ancestors have been checked already.
                    Entry::Occupied(entry) if entry.get().0 == path => break,
                    Entry::Occupied(entry) => {
                        let (_, other) = entry.get();
                        return Err(Arc::new(AnyhowWrapper::from(anyhow!(
                            "{other:?} and {full_path:?} are written in the same batch, but their \
                             paths only differ in case ({:?} and {path:?}), which can't both be \
                             written on a case-insensitive file system",
                            entry.get().0
                        ))));
                    }
                }
            }
        }
        Ok(())
    }
}

/// [`remove_conflicting_entry`] below the root of `inner`, and forgets what was known about the
/// removed entry (see [`Casing::record_replaced`]).
fn remove_conflicting_entry_of(inner: &DiskFileSystemInner, path: &Path) -> io::Result<()> {
    if let Some(removed) = remove_conflicting_entry(inner.root_path(), path)? {
        inner.casing.record_replaced(inner, &removed);
    }
    Ok(())
}

/// Removes the entry that prevents writing a file or a link at `path`, e.g. because a previous
/// session wrote a directory where a file is written now, or the other way around:
///
/// - The first ancestor of `path` (below `root`) that exists, but is not a directory: a file, or a
///   link that doesn't point to a directory.
/// - Otherwise a directory or a link at `path` itself.
///
/// Links are removed, never followed. When an ancestor is a link to a directory, nothing is
/// removed: it doesn't prevent the write, and the entries below it might be outside of `root`.
/// Nothing is removed when `path` is not below `root`.
///
/// Concurrent writes of other paths below the same ancestor might replace the same entry, so an
/// entry that has been replaced by a directory in the meantime is not an error.
///
/// This is only called after a write failed, so it doesn't cost anything for successful writes.
/// The write is attempted again afterwards, even when nothing was removed, as a concurrent write
/// might have replaced the entry.
///
/// Returns the path of the removed entry (if any), so that what is known about it can be forgotten.
fn remove_conflicting_entry(root: &Path, path: &Path) -> io::Result<Option<PathBuf>> {
    if path == root || !path.starts_with(root) {
        return Ok(None);
    }
    let mut ancestors = path
        .ancestors()
        .skip(1)
        .take_while(|ancestor| *ancestor != root && ancestor.starts_with(root))
        .collect::<Vec<_>>();
    // Top-down: an entry below a file doesn't exist.
    ancestors.reverse();
    for ancestor in ancestors {
        match std::fs::symlink_metadata(ancestor) {
            // Nothing below exists, so there is nothing in the way.
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err),
            // Checked first: on Windows, junction points are reported as directories too.
            Ok(meta) if meta.is_symlink() => {
                if std::fs::metadata(ancestor).is_ok_and(|meta| meta.is_dir()) {
                    return Ok(None);
                }
                remove_unless_replaced_by_dir(ancestor, remove_symbolic_link_dir_helper)?;
                return Ok(Some(ancestor.to_owned()));
            }
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                remove_unless_replaced_by_dir(ancestor, |path| std::fs::remove_file(path))?;
                return Ok(Some(ancestor.to_owned()));
            }
        }
    }
    match std::fs::symlink_metadata(path) {
        // Checked first: on Windows, junction points are reported as directories too.
        Ok(meta) if meta.is_symlink() => {
            remove_symbolic_link_dir_helper(path)?;
            Ok(Some(path.to_owned()))
        }
        Ok(meta) if meta.is_dir() => {
            std::fs::remove_dir_all(path).or_else(ignore_not_found)?;
            Ok(Some(path.to_owned()))
        }
        Ok(_) => Ok(None),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

/// Removes the file or link at `path` with `remove`. It is not an error if it doesn't exist
/// anymore, or has been replaced by a directory, e.g. by a concurrent write that removed it, too.
fn remove_unless_replaced_by_dir(
    path: &Path,
    remove: impl FnOnce(&Path) -> io::Result<()>,
) -> io::Result<()> {
    remove(path).or_else(|err| match std::fs::symlink_metadata(path) {
        Err(stat_err) if stat_err.kind() == ErrorKind::NotFound => Ok(()),
        Ok(meta) if meta.is_dir() && !meta.is_symlink() => Ok(()),
        _ => Err(err),
    })
}

fn ignore_not_found(err: io::Error) -> io::Result<()> {
    if err.kind() == ErrorKind::NotFound {
        Ok(())
    } else {
        Err(err)
    }
}

#[cfg(test)]
mod tests {
    use turbo_rcstr::rcstr;
    use turbo_tasks::{Effects, OperationVc, Vc, take_effects};
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

    use super::*;

    #[test]
    fn concurrency_limited_holds_permit_while_polling() {
        use std::{
            cell::Cell,
            pin::pin,
            task::{Context, Poll, Waker},
        };

        /// Records the available permits at the time the wrapped future is dropped.
        struct DropProbe<'a> {
            semaphore: &'a tokio::sync::Semaphore,
            available_on_drop: &'a Cell<Option<usize>>,
        }
        impl Drop for DropProbe<'_> {
            fn drop(&mut self) {
                self.available_on_drop
                    .set(Some(self.semaphore.available_permits()));
            }
        }

        let mut cx = Context::from_waker(Waker::noop());
        let semaphore = tokio::sync::Semaphore::new(0);
        let polls = Cell::new(0);
        let done = Cell::new(false);
        let available_on_drop = Cell::new(None);
        let (polls_ref, done_ref) = (&polls, &done);
        let inner = || {
            let probe = DropProbe {
                semaphore: &semaphore,
                available_on_drop: &available_on_drop,
            };
            std::future::poll_fn(move |_| {
                let _probe = &probe;
                polls_ref.set(polls_ref.get() + 1);
                if done_ref.get() {
                    Poll::Ready(42)
                } else {
                    Poll::Pending
                }
            })
        };

        // The wrapped future is not polled before a permit is available.
        let mut fut = pin!(inner().concurrency_limited(&semaphore));
        assert!(fut.as_mut().poll(&mut cx).is_pending());
        assert_eq!(polls.get(), 0);

        // Once a permit is available, it is held while the wrapped future is pending.
        semaphore.add_permits(1);
        assert!(fut.as_mut().poll(&mut cx).is_pending());
        assert_eq!(polls.get(), 1);
        assert_eq!(semaphore.available_permits(), 0);

        // The wrapped future is dropped on completion, before the permit is released.
        done.set(true);
        assert_eq!(fut.as_mut().poll(&mut cx), Poll::Ready(42));
        assert_eq!(available_on_drop.get(), Some(0));
        assert_eq!(semaphore.available_permits(), 1);

        // Dropping the wrapper while the wrapped future runs drops the wrapped future before
        // releasing the permit.
        done.set(false);
        available_on_drop.set(None);
        {
            let mut fut = pin!(inner().concurrency_limited(&semaphore));
            assert!(fut.as_mut().poll(&mut cx).is_pending());
            assert_eq!(semaphore.available_permits(), 0);
        }
        assert_eq!(available_on_drop.get(), Some(0));
        assert_eq!(semaphore.available_permits(), 1);

        // Dropping the wrapper while waiting for a permit never polls the wrapped future.
        polls.set(0);
        {
            let _held = semaphore.try_acquire().unwrap();
            let mut fut = pin!(inner().concurrency_limited(&semaphore));
            assert!(fut.as_mut().poll(&mut cx).is_pending());
        }
        assert_eq!(polls.get(), 0);
        assert_eq!(semaphore.available_permits(), 1);

        // A closed semaphore still runs the wrapped future.
        semaphore.close();
        done.set(true);
        let mut fut = pin!(inner().concurrency_limited(&semaphore));
        assert_eq!(fut.as_mut().poll(&mut cx), Poll::Ready(42));
    }

    #[turbo_tasks::function(operation, root)]
    async fn extract_effects_operation(op: OperationVc<()>) -> anyhow::Result<Vc<Effects>> {
        let _ = op.resolve().strongly_consistent().await?;
        Ok(take_effects(op).await?.cell())
    }

    #[cfg(not(miri))]
    #[turbo_tasks::function(operation, root)]
    fn external_tracking_filesystem(root: RcStr) -> Vc<DiskFileSystem> {
        DiskFileSystem::new_with_options(
            rcstr!("external-tracking"),
            Vc::cell(root),
            Vec::new(),
            DiskWatcherConfig {
                // Registration must walk back to the canonical root on Windows too.
                recursive_mode: Some(crate::DiskWatcherRecursiveMode::NonRecursive),
                ..Default::default()
            },
            DiskFileSystemMap::empty(),
        )
    }

    #[cfg(not(miri))] // Native filesystem watchers are unavailable under Miri.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn external_tracking_uses_internal_paths() -> Result<()> {
        let scratch = tempfile::tempdir()?;
        let root = std::fs::canonicalize(scratch.path())?;
        std::fs::create_dir(root.join("nested"))?;
        std::fs::write(root.join("nested/input.txt"), "input")?;
        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            let fs = external_tracking_filesystem(RcStr::from(root.to_str().unwrap()))
                .resolve()
                .strongly_consistent()
                .await?;
            let root_path = FileSystemPath {
                fs: ResolvedVc::upcast(fs),
                path: rcstr!(""),
            };
            let fs = fs.await?;
            fs.start_watching().await?;
            let file = root_path.join("nested/input.txt")?;
            let directory = root_path.join("nested")?;
            assert!(turbo_tasks::get_invalidator().is_some());
            fs.track_file(&file).await?;
            fs.track_directory(&directory).await?;
            // Watcher events and writes use these same raw paths as invalidation keys.
            assert!(
                fs.inner
                    .invalidator_map
                    .lock()
                    .unwrap()
                    .contains_key(fs.to_sys_path_raw(&file).as_path())
            );
            assert!(
                fs.inner
                    .dir_invalidator_map
                    .lock()
                    .unwrap()
                    .contains_key(fs.to_sys_path_raw(&directory).as_path())
            );
            fs.stop_watching().await;
            anyhow::Ok(())
        })
        .await
    }

    mod composed_write {
        use std::fs::read_to_string;

        use anyhow::{Result, bail};
        use turbo_rcstr::{RcStr, rcstr};
        use turbo_tasks::{ResolvedVc, State, Vc, read_strongly_consistent_and_apply_effects};
        use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

        use super::extract_effects_operation;
        use crate::{
            CellRope, CellRopeBuilder, ComposedFile, DiskFileSystem, File, FileContent, FileMeta,
            FileSystemPath, Permissions, PersistedFileContent,
            disk::{
                PreparedWrite, WriteEffectContent, capture_composed, composed_content_hash,
                prepare_composed_write, prepare_write,
            },
            rope::Rope,
        };

        #[turbo_tasks::value]
        struct Switch {
            fail: State<bool>,
        }

        #[turbo_tasks::function(operation, root)]
        fn switch_operation() -> Vc<Switch> {
            Switch {
                fail: State::new(false),
            }
            .cell()
        }

        #[turbo_tasks::function(operation, root)]
        fn disk_fs_operation(root: RcStr) -> Vc<DiskFileSystem> {
            DiskFileSystem::new(rcstr!("test"), Vc::cell(root))
        }

        #[turbo_tasks::function]
        async fn item(switch: ResolvedVc<Switch>, text: RcStr) -> Result<Vc<Rope>> {
            if *switch.await?.fail.get() {
                bail!("item {text} failed");
            }
            Ok(Rope::from(text.to_string()).cell())
        }

        /// Composes `a<bc>d<ef>` the way a chunk does: reading each item's task output.
        #[turbo_tasks::function]
        async fn compose(switch: ResolvedVc<Switch>) -> Result<Vc<CellRope>> {
            let mut builder = CellRopeBuilder::default();
            builder += "a";
            for (text, separator) in [("bc", "d"), ("ef", "")] {
                let cell = item(*switch, text.into()).to_resolved().await?;
                cell.await?;
                builder.push_cell(cell);
                builder.push_static_bytes(separator.as_bytes());
            }
            Ok(builder.build_cell())
        }

        #[turbo_tasks::function(operation, root)]
        async fn write_operation(
            fs: ResolvedVc<DiskFileSystem>,
            switch: ResolvedVc<Switch>,
        ) -> Result<()> {
            let path = FileSystemPath {
                fs: ResolvedVc::upcast(fs),
                path: rcstr!("out.js"),
            };
            let rope = compose(*switch).to_resolved().await?;
            path.write_composed(ComposedFile::new(rope, FileMeta::default()).cell())
                .await?;
            Ok(())
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn writes_composed_bytes_and_surfaces_item_errors() {
            let scratch = tempfile::tempdir().unwrap();
            let out = scratch.path().join("out.js");
            let root: RcStr = scratch.path().to_str().unwrap().into();
            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));
            tt.run_once(async move {
                let fs = disk_fs_operation(root)
                    .resolve()
                    .strongly_consistent()
                    .await?;
                let switch_op = switch_operation();
                let switch = switch_op.resolve().strongly_consistent().await?;

                read_strongly_consistent_and_apply_effects(
                    extract_effects_operation(write_operation(fs, switch)),
                    |e| e,
                )
                .await?;
                assert_eq!(read_to_string(&out).unwrap(), "abcdef");

                // An item error fails the write; the previous file is left untouched (no partial
                // or stale content is written).
                switch_op.read_strongly_consistent().await?.fail.set(true);
                let Err(err) = read_strongly_consistent_and_apply_effects(
                    extract_effects_operation(write_operation(fs, switch)),
                    |e| e,
                )
                .await
                else {
                    panic!("the write must fail when an item fails");
                };
                assert!(
                    format!("{err:?}").contains("item bc failed"),
                    "unexpected error: {err:?}"
                );
                assert_eq!(read_to_string(&out).unwrap(), "abcdef");

                // Once the item recovers, the write succeeds again.
                switch_op.read_strongly_consistent().await?.fail.set(false);
                read_strongly_consistent_and_apply_effects(
                    extract_effects_operation(write_operation(fs, switch)),
                    |e| e,
                )
                .await?;
                assert_eq!(read_to_string(&out).unwrap(), "abcdef");
                anyhow::Ok(())
            })
            .await
            .unwrap();
        }

        #[turbo_tasks::function]
        fn same_rope() -> Vc<CellRope> {
            let mut builder = CellRopeBuilder::default();
            builder += "same";
            builder.build_cell()
        }

        #[turbo_tasks::function(operation, root)]
        fn same_rope_operation() -> Vc<CellRope> {
            same_rope()
        }

        /// A meta for a script: executable, written atomically.
        fn script_meta() -> FileMeta {
            File::from("")
                .with_permissions(Permissions::Executable)
                .with_atomic_write()
                .meta()
                .clone()
        }

        fn meta(executable: bool) -> FileMeta {
            if executable {
                script_meta()
            } else {
                FileMeta::default()
            }
        }

        #[turbo_tasks::function(operation, root)]
        async fn prepare_composed_operation(executable: bool) -> Result<Vc<PreparedWrite>> {
            let rope = same_rope().to_resolved().await?;
            Ok(prepare_composed_write(
                ComposedFile::new(rope, meta(executable)).cell(),
            ))
        }

        #[turbo_tasks::function(operation, root)]
        fn prepare_flat_operation(executable: bool) -> Vc<PreparedWrite> {
            prepare_write(
                FileContent::Content(File::from("same").with_meta(meta(executable))).cell(),
            )
        }

        /// A composed write persists only the rope, with the hash a flat write of the same bytes
        /// and meta gets, so switching a path between the two doesn't rewrite an unchanged file,
        /// while a meta-only change does.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn composed_and_flat_writes_of_the_same_bytes_share_their_hash() {
            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));
            tt.run_once(async move {
                for executable in [false, true] {
                    let composed = prepare_composed_operation(executable)
                        .read_strongly_consistent()
                        .await?;
                    let flat = prepare_flat_operation(executable)
                        .read_strongly_consistent()
                        .await?;
                    assert!(matches!(
                        composed.content,
                        WriteEffectContent::Composed { .. }
                    ));
                    assert!(matches!(flat.content, WriteEffectContent::Flat(_)));
                    assert_eq!(composed.content_hash, flat.content_hash);
                }
                let plain = prepare_composed_operation(false)
                    .read_strongly_consistent()
                    .await?;
                let script = prepare_composed_operation(true)
                    .read_strongly_consistent()
                    .await?;
                assert_ne!(plain.content_hash, script.content_hash);
                anyhow::Ok(())
            })
            .await
            .unwrap();
        }

        #[turbo_tasks::value]
        struct Executable {
            executable: State<bool>,
        }

        #[turbo_tasks::function(operation, root)]
        fn executable_operation() -> Vc<Executable> {
            Executable {
                executable: State::new(false),
            }
            .cell()
        }

        /// Writes `same` to `composed.sh` (composed) and `flat.sh` (flat), both with the meta
        /// `executable` selects.
        #[turbo_tasks::function(operation, root)]
        async fn write_with_meta_operation(
            fs: ResolvedVc<DiskFileSystem>,
            executable: ResolvedVc<Executable>,
        ) -> Result<()> {
            let meta = meta(*executable.await?.executable.get());
            let path = |name: &str| FileSystemPath {
                fs: ResolvedVc::upcast(fs),
                path: name.into(),
            };
            let rope = same_rope().to_resolved().await?;
            path("composed.sh")
                .write_composed(ComposedFile::new(rope, meta.clone()).cell())
                .await?;
            path("flat.sh")
                .write(FileContent::Content(File::from("same").with_meta(meta)).cell())
                .await?;
            Ok(())
        }

        /// A composed write applies its meta like a flat write does, and a meta-only change
        /// rewrites the file.
        #[cfg(unix)]
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn composed_writes_apply_their_meta() {
            use std::os::unix::fs::PermissionsExt;

            let scratch = tempfile::tempdir().unwrap();
            let dir = scratch.path().to_path_buf();
            let root: RcStr = dir.to_str().unwrap().into();
            let mode = move |name: &str| {
                std::fs::metadata(dir.join(name))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o111
            };
            let dir = scratch.path().to_path_buf();
            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));
            tt.run_once(async move {
                let fs = disk_fs_operation(root)
                    .resolve()
                    .strongly_consistent()
                    .await?;
                let executable_op = executable_operation();
                let executable = executable_op.resolve().strongly_consistent().await?;

                read_strongly_consistent_and_apply_effects(
                    extract_effects_operation(write_with_meta_operation(fs, executable)),
                    |e| e,
                )
                .await?;
                assert_eq!(mode("composed.sh"), mode("flat.sh"));
                assert_eq!(mode("composed.sh"), 0, "default meta isn't executable");

                executable_op
                    .read_strongly_consistent()
                    .await?
                    .executable
                    .set(true);
                read_strongly_consistent_and_apply_effects(
                    extract_effects_operation(write_with_meta_operation(fs, executable)),
                    |e| e,
                )
                .await?;
                for name in ["composed.sh", "flat.sh"] {
                    assert_eq!(read_to_string(dir.join(name)).unwrap(), "same", "{name}");
                }
                assert_ne!(mode("composed.sh"), 0, "the meta-only change is applied");
                assert_eq!(mode("composed.sh"), mode("flat.sh"));
                anyhow::Ok(())
            })
            .await
            .unwrap();
        }

        /// Capturing a composed write whose rope no longer reads the declared bytes captures
        /// nothing, so applying it retries instead of writing stale bytes.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn mismatched_composed_capture_captures_nothing() {
            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));
            tt.run_once(async move {
                let rope = same_rope_operation()
                    .resolve()
                    .strongly_consistent()
                    .await?;

                let default_meta = FileMeta::default();
                let Some(PersistedFileContent::Content(file)) = capture_composed(
                    rope,
                    &default_meta,
                    composed_content_hash(File::from("same")),
                )
                .await
                else {
                    bail!("expected the rope's bytes to be captured");
                };
                assert_eq!(file.content().to_str()?, "same");

                assert!(
                    capture_composed(
                        rope,
                        &default_meta,
                        composed_content_hash(File::from("other"))
                    )
                    .await
                    .is_none()
                );
                // The meta is part of the hash: bytes captured for another meta don't match.
                assert!(
                    capture_composed(
                        rope,
                        &script_meta(),
                        composed_content_hash(File::from("same"))
                    )
                    .await
                    .is_none()
                );
                anyhow::Ok(())
            })
            .await
            .unwrap();
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_try_from_sys_path() {
        let sys_root = if cfg!(windows) {
            Path::new(r"C:\fake\root")
        } else {
            Path::new(r"/fake/root")
        };

        let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async {
            assert_try_from_sys_path_operation(RcStr::from(sys_root.to_str().unwrap()))
                .read_strongly_consistent()
                .await?;

            anyhow::Ok(())
        })
        .await
        .unwrap();
    }

    #[turbo_tasks::function(operation, root)]
    async fn assert_try_from_sys_path_operation(sys_root: RcStr) -> anyhow::Result<()> {
        let sys_root = Path::new(sys_root.as_str());
        let fs_vc = DiskFileSystem::new(
            rcstr!("temp"),
            Vc::cell(RcStr::from(sys_root.to_str().unwrap())),
        )
        .to_resolved()
        .await?;
        let fs = fs_vc.await?;
        let fs_root_path = fs_vc.root().await?;

        assert_eq!(
            fs.try_from_sys_path(
                fs_vc,
                &Path::new("relative").join("directory"),
                /* relative_to */ None,
            )
            .unwrap()
            .path,
            "relative/directory"
        );

        assert_eq!(
            fs.try_from_sys_path(
                fs_vc,
                &sys_root
                    .join("absolute")
                    .join("directory")
                    .join("..")
                    .join("normalized_path"),
                /* relative_to */ Some(&fs_root_path.join("ignored").unwrap()),
            )
            .unwrap()
            .path,
            "absolute/normalized_path"
        );

        assert_eq!(
            fs.try_from_sys_path(
                fs_vc,
                Path::new("child"),
                /* relative_to */ Some(&fs_root_path.join("parent").unwrap()),
            )
            .unwrap()
            .path,
            "parent/child"
        );

        assert_eq!(
            fs.try_from_sys_path(
                fs_vc,
                &Path::new("..").join("parallel_dir"),
                /* relative_to */ Some(&fs_root_path.join("parent").unwrap()),
            )
            .unwrap()
            .path,
            "parallel_dir"
        );

        assert_eq!(
            fs.try_from_sys_path(
                fs_vc,
                &Path::new("relative")
                    .join("..")
                    .join("..")
                    .join("leaves_root"),
                /* relative_to */ None,
            ),
            None
        );

        assert_eq!(
            fs.try_from_sys_path(
                fs_vc,
                &sys_root
                    .join("absolute")
                    .join("..")
                    .join("..")
                    .join("leaves_root"),
                /* relative_to */ None,
            ),
            None
        );

        Ok(())
    }

    #[cfg(test)]
    mod created_dirs_tests {
        use std::{
            fs::{FileTimes, create_dir_all, read_to_string},
            path::Path,
            time::{Duration, SystemTime},
        };

        use turbo_rcstr::{RcStr, rcstr};
        use turbo_tasks::{
            Effects, ResolvedVc, Vc, read_strongly_consistent_and_apply_effects, take_effects,
        };
        use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

        use crate::{DiskFileSystem, File, FileContent, FileSystem};

        #[turbo_tasks::function(operation, root)]
        fn disk_file_system_operation(root: RcStr) -> Vc<DiskFileSystem> {
            DiskFileSystem::new(rcstr!("test"), Vc::cell(root))
        }

        #[turbo_tasks::function(operation, root)]
        async fn write_operation(
            fs: ResolvedVc<DiskFileSystem>,
            path: RcStr,
            contents: RcStr,
        ) -> anyhow::Result<()> {
            fs.root()
                .await?
                .join(&path)?
                .write(
                    FileContent::Content(File::from_bytes(contents.to_string().into_bytes()))
                        .cell(),
                )
                .await?;
            Ok(())
        }

        #[turbo_tasks::function(operation, root)]
        async fn write_effects_operation(
            fs: ResolvedVc<DiskFileSystem>,
            path: RcStr,
            contents: RcStr,
        ) -> anyhow::Result<Vc<Effects>> {
            let write_op = write_operation(fs, path, contents);
            write_op.read_strongly_consistent().await?;
            Ok(take_effects(write_op).await?.cell())
        }

        async fn write(
            fs: ResolvedVc<DiskFileSystem>,
            path: &str,
            contents: &str,
        ) -> anyhow::Result<()> {
            read_strongly_consistent_and_apply_effects(
                write_effects_operation(fs, RcStr::from(path), RcStr::from(contents)),
                |e| e,
            )
            .await?;
            Ok(())
        }

        fn set_old_mtime(path: &Path) -> SystemTime {
            let old = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
            std::fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_times(FileTimes::new().set_modified(old))
                .unwrap();
            old
        }

        fn mtime(path: &Path) -> SystemTime {
            std::fs::metadata(path).unwrap().modified().unwrap()
        }

        /// Runs `test` with a [`DiskFileSystem`] for a new temporary directory.
        macro_rules! run {
            (async |$fs:ident, $root:ident| $body:block) => {{
                let scratch = tempfile::tempdir().unwrap();
                let root_buf = scratch.path().to_owned();
                let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                    BackendOptions::default(),
                    noop_backing_storage(),
                ));
                tt.run_once(async move {
                    let $root: &Path = &root_buf;
                    let $fs = disk_file_system_operation(RcStr::from($root.to_str().unwrap()))
                        .resolve()
                        .strongly_consistent()
                        .await?;
                    $body
                })
                .await
                .unwrap();
            }};
        }

        /// Directories created by writes are recorded, and later writes into them write the new
        /// content.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn writes_into_created_directories() {
            run!(async |fs, root| {
                write(fs, "out/a/file.txt", "one").await?;
                assert_eq!(read_to_string(root.join("out/a/file.txt"))?, "one");
                let inner = fs.await?.inner.clone();
                assert!(inner.created_dirs.contains(&root.join("out")));
                assert!(inner.created_dirs.contains(&root.join("out/a")));
                assert!(!inner.created_dirs.contains(root));

                write(fs, "out/a/file.txt", "two").await?;
                assert_eq!(read_to_string(root.join("out/a/file.txt"))?, "two");
                write(fs, "out/a/other.txt", "three").await?;
                assert_eq!(read_to_string(root.join("out/a/other.txt"))?, "three");
                Ok(())
            });
        }

        /// Writes into directories that existed before still compare with the existing file and
        /// don't rewrite it when the content is the same.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn skips_identical_writes_in_existing_directories() {
            run!(async |fs, root| {
                create_dir_all(root.join("existing"))?;
                std::fs::write(root.join("existing/file.txt"), "same")?;
                let old = set_old_mtime(&root.join("existing/file.txt"));

                write(fs, "existing/file.txt", "same").await?;
                assert_eq!(mtime(&root.join("existing/file.txt")), old);
                assert!(
                    !fs.await?
                        .inner
                        .created_dirs
                        .contains(&root.join("existing"))
                );

                write(fs, "existing/file.txt", "changed").await?;
                assert_eq!(read_to_string(root.join("existing/file.txt"))?, "changed");
                Ok(())
            });
        }

        /// A created directory that is removed during the session is created again by the next
        /// write into it.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn recreates_removed_directories() {
            run!(async |fs, root| {
                write(fs, "out/a/file.txt", "one").await?;
                std::fs::remove_dir_all(root.join("out"))?;

                write(fs, "out/a/file.txt", "two").await?;
                assert_eq!(read_to_string(root.join("out/a/file.txt"))?, "two");
                write(fs, "out/a/other.txt", "three").await?;
                assert_eq!(read_to_string(root.join("out/a/other.txt"))?, "three");
                let inner = fs.await?.inner.clone();
                // The directories were created by this filesystem again.
                assert!(inner.created_dirs.contains(&root.join("out")));
                assert!(inner.created_dirs.contains(&root.join("out/a")));
                Ok(())
            });
        }

        /// Invalidating the filesystem forgets all created directories.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn invalidate_forgets_created_directories() {
            run!(async |fs, root| {
                write(fs, "out/file.txt", "one").await?;
                let fs = fs.await?;
                assert!(fs.inner.created_dirs.contains(&root.join("out")));
                fs.invalidate();
                assert!(!fs.inner.created_dirs.contains(&root.join("out")));
                Ok(())
            });
        }
    }

    /// Writes replace entries of a different type that are in the way, e.g. left behind by a
    /// previous session that wrote a directory where a file is written now.
    #[cfg(test)]
    mod conflicting_entry_tests {
        use std::{
            fs::{create_dir_all, read_to_string, write},
            path::Path,
        };

        use turbo_rcstr::{RcStr, rcstr};
        use turbo_tasks::{
            Effects, ResolvedVc, Vc, read_strongly_consistent_and_apply_effects, take_effects,
        };
        use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

        use crate::{
            DiskFileSystem, File, FileContent, FileSystem, WriteLinkContent, WriteLinkTargetType,
        };

        #[turbo_tasks::function(operation, root)]
        fn disk_file_system_operation(root: RcStr) -> Vc<DiskFileSystem> {
            DiskFileSystem::new(rcstr!("test"), Vc::cell(root))
        }

        /// Writes `contents` to `path`, or a link to `link_target` at `path`.
        #[turbo_tasks::function(operation, root)]
        async fn write_operation(
            fs: ResolvedVc<DiskFileSystem>,
            path: RcStr,
            contents: RcStr,
            link_target: Option<RcStr>,
        ) -> anyhow::Result<()> {
            let root = fs.root().owned().await?;
            let path = root.join(&path)?;
            if let Some(link_target) = link_target {
                fs.write_link(
                    path,
                    WriteLinkContent {
                        target: root.join(&link_target)?,
                        target_type: WriteLinkTargetType::DirectoryOrJunctionPoint,
                    }
                    .cell(),
                )
                .await?;
            } else {
                path.write(
                    FileContent::Content(File::from_bytes(contents.to_string().into_bytes()))
                        .cell(),
                )
                .await?;
            }
            Ok(())
        }

        #[turbo_tasks::function(operation, root)]
        async fn write_effects_operation(
            fs: ResolvedVc<DiskFileSystem>,
            path: RcStr,
            contents: RcStr,
            link_target: Option<RcStr>,
        ) -> anyhow::Result<Vc<Effects>> {
            let write_op = write_operation(fs, path, contents, link_target);
            write_op.read_strongly_consistent().await?;
            Ok(take_effects(write_op).await?.cell())
        }

        async fn apply(
            fs: ResolvedVc<DiskFileSystem>,
            path: &str,
            contents: &str,
            link_target: Option<&str>,
        ) -> anyhow::Result<()> {
            read_strongly_consistent_and_apply_effects(
                write_effects_operation(
                    fs,
                    RcStr::from(path),
                    RcStr::from(contents),
                    link_target.map(RcStr::from),
                ),
                |e| e,
            )
            .await?;
            Ok(())
        }

        /// Runs `test` with a [`DiskFileSystem`] for a new temporary directory.
        macro_rules! run {
            (async |$fs:ident, $root:ident| $body:block) => {{
                let scratch = tempfile::tempdir().unwrap();
                let root_buf = scratch.path().to_owned();
                let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                    BackendOptions::default(),
                    noop_backing_storage(),
                ));
                tt.run_once(async move {
                    let $root: &Path = &root_buf;
                    let $fs = disk_file_system_operation(RcStr::from($root.to_str().unwrap()))
                        .resolve()
                        .strongly_consistent()
                        .await?;
                    $body
                })
                .await
                .unwrap();
            }};
        }

        /// A directory (with content) at the path of a written file is replaced by the file.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn replaces_directory_with_file() {
            run!(async |fs, root| {
                create_dir_all(root.join("out/page/nested"))?;
                write(root.join("out/page/nested/old.txt"), "old")?;

                apply(fs, "out/page", "file", None).await?;
                assert_eq!(read_to_string(root.join("out/page"))?, "file");
                Ok(())
            });
        }

        /// A file at the path of an ancestor directory of a written file is replaced by the
        /// directory.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn replaces_file_with_directory() {
            run!(async |fs, root| {
                create_dir_all(root.join("out"))?;
                write(root.join("out/page"), "old")?;

                apply(fs, "out/page/nested/file.txt", "file", None).await?;
                assert_eq!(
                    read_to_string(root.join("out/page/nested/file.txt"))?,
                    "file"
                );
                Ok(())
            });
        }

        /// A directory (with content) at the path of a written link is replaced by the link,
        /// and a file at the path of an ancestor directory of a written link is replaced by the
        /// directory.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn replaces_entries_with_link() {
            run!(async |fs, root| {
                create_dir_all(root.join("target"))?;
                write(root.join("target/data.txt"), "data")?;
                create_dir_all(root.join("out/link/nested"))?;
                write(root.join("out/link/nested/old.txt"), "old")?;
                write(root.join("out/file"), "old")?;

                apply(fs, "out/link", "", Some("target")).await?;
                apply(fs, "out/file/link", "", Some("target")).await?;
                for link in ["out/link", "out/file/link"] {
                    assert_eq!(read_to_string(root.join(link).join("data.txt"))?, "data");
                    #[cfg(not(windows))]
                    assert!(std::fs::read_link(root.join(link)).is_ok());
                }
                // The link target is not touched.
                assert_eq!(read_to_string(root.join("target/data.txt"))?, "data");
                Ok(())
            });
        }

        #[turbo_tasks::function(operation, root)]
        async fn write_many_operation(
            fs: ResolvedVc<DiskFileSystem>,
            paths: Vec<RcStr>,
        ) -> anyhow::Result<()> {
            let root = fs.root().owned().await?;
            for path in paths {
                root.join(&path)?
                    .write(FileContent::Content(File::from_bytes(path.as_bytes().to_vec())).cell())
                    .await?;
            }
            Ok(())
        }

        #[turbo_tasks::function(operation, root)]
        async fn write_many_effects_operation(
            fs: ResolvedVc<DiskFileSystem>,
            paths: Vec<RcStr>,
        ) -> anyhow::Result<Vc<Effects>> {
            let write_op = write_many_operation(fs, paths);
            write_op.read_strongly_consistent().await?;
            Ok(take_effects(write_op).await?.cell())
        }

        /// Concurrent writes below the same file, which they all replace by a directory.
        #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
        async fn concurrently_replaces_file_with_directory() {
            run!(async |fs, root| {
                create_dir_all(root.join("out"))?;
                write(root.join("out/page"), "old")?;

                let paths = (0..64)
                    .map(|i| RcStr::from(format!("out/page/{}/file{i}.txt", i % 4)))
                    .collect::<Vec<_>>();
                read_strongly_consistent_and_apply_effects(
                    write_many_effects_operation(fs, paths.clone()),
                    |e| e,
                )
                .await?;
                for path in paths {
                    assert_eq!(read_to_string(root.join(&*path))?, &*path);
                }
                Ok(())
            });
        }

        /// A failing write of the root itself never removes the root.
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn does_not_remove_the_root() {
            run!(async |fs, root| {
                write(root.join("data.txt"), "data")?;

                assert!(apply(fs, "", "file", None).await.is_err());
                assert_eq!(read_to_string(root.join("data.txt"))?, "data");
                Ok(())
            });
        }

        /// Nothing is removed through a link to a directory, which might be outside of the root.
        #[cfg(unix)]
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn does_not_remove_entries_through_links() {
            let outside = tempfile::tempdir().unwrap();
            let outside_path = outside.path().to_owned();
            create_dir_all(outside_path.join("page/nested")).unwrap();
            write(outside_path.join("page/nested/data.txt"), "data").unwrap();
            let link_target = outside_path.clone();
            run!(async |fs, root| {
                create_dir_all(root.join("out"))?;
                std::os::unix::fs::symlink(&link_target, root.join("out/link"))?;

                assert!(apply(fs, "out/link/page", "file", None).await.is_err());
                Ok(())
            });
            assert_eq!(
                read_to_string(outside_path.join("page/nested/data.txt")).unwrap(),
                "data"
            );
        }
    }

    #[cfg(test)]
    mod symlink_tests {
        use std::{
            fs::{File, create_dir_all, read_to_string},
            io::Write,
        };

        use rand::{RngExt, SeedableRng};
        use turbo_rcstr::{RcStr, rcstr};
        use turbo_tasks::{ResolvedVc, Vc, read_strongly_consistent_and_apply_effects};
        use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

        use super::extract_effects_operation;
        #[cfg(all(unix, debug_assertions))]
        use crate::{DirectoryContent, FileContent, RawDirectoryContent};
        use crate::{
            DiskFileSystem, FileSystem, FileSystemPath, LinkContent, LinkTarget, WriteLinkContent,
            WriteLinkTargetType,
        };
        #[cfg(unix)]
        use crate::{FileSystemEntryType, RealPathErrorType, canonicalize_to_rcstr};

        #[turbo_tasks::function(operation, root)]
        async fn test_write_link_effect_operation(
            fs: ResolvedVc<DiskFileSystem>,
            path: FileSystemPath,
            target: RcStr,
        ) -> anyhow::Result<()> {
            let file_target = path.join(&format!("{target}/data.txt"))?;
            let directory_target = path.join(&target)?;
            let write_file = |f| {
                fs.write_link(
                    f,
                    WriteLinkContent {
                        target: file_target.clone(),
                        target_type: WriteLinkTargetType::FileNonPortable,
                    }
                    .cell(),
                )
            };
            // Write it twice (same content)
            write_file(path.join("symlink-file")?).await?;
            write_file(path.join("symlink-file")?).await?;

            let write_dir = |f| {
                fs.write_link(
                    f,
                    WriteLinkContent {
                        target: directory_target.clone(),
                        target_type: WriteLinkTargetType::DirectoryOrJunctionPoint,
                    }
                    .cell(),
                )
            };
            // Write it twice (same content)
            write_dir(path.join("symlink-dir")?).await?;
            write_dir(path.join("symlink-dir")?).await?;

            fs.write_link(
                path.join("symlink-parent")?,
                WriteLinkContent {
                    target: path,
                    target_type: WriteLinkTargetType::DirectoryOrJunctionPoint,
                }
                .cell(),
            )
            .await?;

            Ok(())
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_write_link() {
            let scratch = tempfile::tempdir().unwrap();
            let path = scratch.path().to_owned();

            create_dir_all(path.join("subdir-a")).unwrap();
            File::create_new(path.join("subdir-a/data.txt"))
                .unwrap()
                .write_all(b"foo")
                .unwrap();
            create_dir_all(path.join("subdir-b")).unwrap();
            File::create_new(path.join("subdir-b/data.txt"))
                .unwrap()
                .write_all(b"bar")
                .unwrap();
            let root = path.to_str().unwrap().into();

            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));

            tt.run_once(async move {
                let fs = disk_file_system_operation(root)
                    .resolve()
                    .strongly_consistent()
                    .await?;
                let root_path = disk_file_system_root(fs);

                read_strongly_consistent_and_apply_effects(
                    extract_effects_operation(test_write_link_effect_operation(
                        fs,
                        root_path.clone(),
                        rcstr!("subdir-a"),
                    )),
                    |e| e,
                )
                .await?;

                assert_eq!(read_to_string(path.join("symlink-file")).unwrap(), "foo");
                assert_eq!(
                    read_to_string(path.join("symlink-dir/data.txt")).unwrap(),
                    "foo"
                );
                #[cfg(not(windows))]
                assert_eq!(
                    std::fs::read_link(path.join("symlink-parent")).unwrap(),
                    std::path::PathBuf::from(".")
                );

                // Write the same links again but with different targets
                read_strongly_consistent_and_apply_effects(
                    extract_effects_operation(test_write_link_effect_operation(
                        fs,
                        root_path,
                        rcstr!("subdir-b"),
                    )),
                    |e| e,
                )
                .await?;

                assert_eq!(read_to_string(path.join("symlink-file")).unwrap(), "bar");
                assert_eq!(
                    read_to_string(path.join("symlink-dir/data.txt")).unwrap(),
                    "bar"
                );

                anyhow::Ok(())
            })
            .await
            .unwrap();
        }

        /// A relative symlink's `target` must be the raw link-relative value stored on disk
        /// (consumers like `realpath_with_links` and `write_link` resolve it against the
        /// directory *containing* the link). It must not be normalized or made root-relative.
        #[turbo_tasks::function(operation, root)]
        async fn assert_read_relative_symlink_operation(
            fs: ResolvedVc<DiskFileSystem>,
            root_path: FileSystemPath,
        ) -> anyhow::Result<()> {
            // sub/link-sibling -> foo.txt     (resolves to sub/foo.txt)
            let sibling = fs.read_link(root_path.join("sub/link-sibling")?).await?;
            assert_eq!(
                *sibling,
                LinkContent::Link {
                    target: LinkTarget::Relative {
                        raw: rcstr!("foo.txt"),
                        resolved: root_path.join("sub/foo.txt")?,
                    },
                }
            );

            // sub/link-parent -> ../root.txt  (resolves to root.txt)
            let parent = fs.read_link(root_path.join("sub/link-parent")?).await?;
            assert_eq!(
                *parent,
                LinkContent::Link {
                    target: LinkTarget::Relative {
                        raw: rcstr!("../root.txt"),
                        resolved: root_path.join("root.txt")?,
                    },
                }
            );

            Ok(())
        }

        #[cfg(all(unix, debug_assertions))]
        #[turbo_tasks::function(operation, root)]
        async fn assert_read_realpath_operation(root_path: FileSystemPath) -> anyhow::Result<()> {
            let unresolved_dir = root_path.join("alias/child")?;
            let resolved_dir = unresolved_dir
                .realpath()
                .await?
                .expect("the linked directory should resolve");

            assert_ne!(unresolved_dir, resolved_dir);
            // DETERMINISM: Only the read error is asserted; no entries are enumerated.
            let error = unresolved_dir
                .read_dir()
                .await
                .expect_err("a directory read through a symlinked parent must be rejected");
            let message = format!("{error:#}");
            assert!(message.contains("alias/child"));
            assert!(message.contains("real/child"));
            // DETERMINISM: Only key presence is checked, independent of entry order.
            assert!(matches!(
                &*resolved_dir.read_dir().await?,
                DirectoryContent::Entries(entries) if entries.contains_key(&rcstr!("data.txt"))
            ));

            // DETERMINISM: Only NotFound is asserted; no entries are enumerated.
            assert!(matches!(
                &*root_path.join("file-alias")?.raw_read_dir().await?,
                RawDirectoryContent::NotFound
            ));

            let unresolved_file = unresolved_dir.join("data.txt")?;
            let resolved_file = unresolved_file
                .realpath()
                .await?
                .expect("the linked file should resolve");
            assert_ne!(unresolved_file, resolved_file);
            let error = unresolved_file
                .read()
                .await
                .expect_err("a file read through a symlinked parent must be rejected");
            let message = format!("{error:#}");
            assert!(message.contains("alias/child/data.txt"));
            assert!(message.contains("real/child/data.txt"));
            assert!(matches!(
                &*resolved_file.read().await?,
                FileContent::Content(_)
            ));

            Ok(())
        }

        #[cfg(all(unix, debug_assertions))]
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_reads_require_realpath() {
            use std::os::unix::fs::symlink;

            let scratch = tempfile::tempdir().unwrap();
            let path = scratch.path().to_owned();
            create_dir_all(path.join("real/child")).unwrap();
            File::create_new(path.join("real/child/data.txt")).unwrap();
            symlink("real", path.join("alias")).unwrap();
            symlink("real/child/data.txt", path.join("file-alias")).unwrap();

            let root = canonicalize_to_rcstr(&path).unwrap();
            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));

            tt.run_once(async move {
                let fs = disk_file_system_operation(root)
                    .resolve()
                    .strongly_consistent()
                    .await?;
                let root_path = disk_file_system_root(fs);
                assert_read_realpath_operation(root_path)
                    .read_strongly_consistent()
                    .await?;
                anyhow::Ok(())
            })
            .await
            .unwrap();
        }

        /// `read_link` never looks at the target, so a dangling link still reads back as a valid
        /// [`LinkContent::Link`]. Resolving it reports the missing target.
        #[cfg(unix)]
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_dangling_symlink() {
            use std::os::unix::fs::symlink;

            let scratch = tempfile::tempdir().unwrap();
            let path = scratch.path().to_owned();
            create_dir_all(path.join("sub")).unwrap();
            create_dir_all(path.join("target-dir")).unwrap();
            symlink("missing.txt", path.join("sub/link-dangling")).unwrap();
            symlink("link-dangling", path.join("sub/link-chain")).unwrap();
            symlink("../target-dir", path.join("sub/link-dir")).unwrap();

            let root = canonicalize_to_rcstr(&path).unwrap();

            #[turbo_tasks::function(operation, root)]
            async fn assert_operation(
                fs: ResolvedVc<DiskFileSystem>,
                root_path: FileSystemPath,
            ) -> anyhow::Result<()> {
                let link_path = root_path.join("sub/link-dangling")?;

                // The link itself is perfectly valid; only its target is missing.
                let link = fs.read_link(link_path.clone()).await?;
                let LinkContent::Link { target } = &*link else {
                    anyhow::bail!("expected a valid link, got {link:?}");
                };
                assert_eq!(
                    *target,
                    LinkTarget::Relative {
                        raw: rcstr!("missing.txt"),
                        resolved: root_path.join("sub/missing.txt")?,
                    }
                );
                assert_eq!(target.target_type().await?, FileSystemEntryType::NotFound,);

                // `realpath` follows the link and reports the missing target.
                let result = link_path.realpath_with_links().await?;
                assert!(matches!(
                    result.path_result.as_ref().unwrap_err().kind(),
                    RealPathErrorType::NotFound
                ));

                // The same missing target after another link is also reported as not found.
                let chain_path = root_path.join("sub/link-chain")?;
                let result = chain_path.realpath_with_links().await?;
                assert!(matches!(
                    result.path_result.as_ref().unwrap_err().kind(),
                    RealPathErrorType::NotFound
                ));

                // A missing path beneath a resolved directory link is reported as not found.
                let missing_in_linked_dir = root_path.join("sub/link-dir/package.json")?;
                let result = missing_in_linked_dir.realpath_with_links().await?;
                assert!(matches!(
                    result.path_result.as_ref().unwrap_err().kind(),
                    RealPathErrorType::NotFound
                ));

                // A path that simply doesn't exist is also reported as not found.
                let missing = root_path.join("sub/missing.txt")?;
                let result = missing.realpath_with_links().await?;
                assert!(matches!(
                    result.path_result.as_ref().unwrap_err().kind(),
                    RealPathErrorType::NotFound
                ));

                Ok(())
            }

            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));

            tt.run_once(async move {
                let fs = disk_file_system_operation(root)
                    .resolve()
                    .strongly_consistent()
                    .await?;

                assert_operation(fs, disk_file_system_root(fs))
                    .read_strongly_consistent()
                    .await?;

                anyhow::Ok(())
            })
            .await
            .unwrap();

            tt.stop_and_wait().await;
        }

        #[cfg(unix)]
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_link_target_resolved_type_through_chain() {
            use std::os::unix::fs::symlink;

            let scratch = tempfile::tempdir().unwrap();
            let path = scratch.path().to_owned();
            create_dir_all(path.join("target-dir")).unwrap();
            File::create_new(path.join("target-file")).unwrap();
            symlink("target-dir", path.join("dir-inner")).unwrap();
            symlink("dir-inner", path.join("dir-outer")).unwrap();
            symlink("target-file", path.join("file-inner")).unwrap();
            symlink("file-inner", path.join("file-outer")).unwrap();
            symlink("../outside", path.join("invalid-inner")).unwrap();
            symlink("invalid-inner", path.join("invalid-outer")).unwrap();

            let root = canonicalize_to_rcstr(&path).unwrap();

            #[turbo_tasks::function(operation, root)]
            async fn assert_operation(
                fs: ResolvedVc<DiskFileSystem>,
                root_path: FileSystemPath,
            ) -> anyhow::Result<()> {
                for (input_path, expected_output) in [
                    ("dir-outer", FileSystemEntryType::Directory),
                    ("file-outer", FileSystemEntryType::File),
                    ("invalid-outer", FileSystemEntryType::Error),
                ] {
                    let link = fs.read_link(root_path.join(input_path)?).await?;
                    let LinkContent::Link { target } = &*link else {
                        anyhow::bail!("expected a valid link, got {link:?}");
                    };
                    assert_eq!(target.resolved_type().await?, expected_output);
                }

                Ok(())
            }

            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));

            tt.run_once(async move {
                let fs = disk_file_system_operation(root)
                    .resolve()
                    .strongly_consistent()
                    .await?;

                assert_operation(fs, disk_file_system_root(fs))
                    .read_strongly_consistent()
                    .await?;

                anyhow::Ok(())
            })
            .await
            .unwrap();

            tt.stop_and_wait().await;
        }

        /// A relative target can step above the root and return to it, but a target that ends
        /// outside all configured roots is invalid.
        #[cfg(unix)]
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_read_escaping_relative_symlink() {
            use std::os::unix::fs::symlink;

            let scratch = tempfile::tempdir().unwrap();
            // The fs root is a subdirectory, so that `../..` can step above it and back in.
            let path = scratch.path().join("the-root");
            create_dir_all(path.join("sub")).unwrap();
            File::create_new(path.join("root.txt"))
                .unwrap()
                .write_all(b"root")
                .unwrap();
            // Steps above the root and back down into it.
            symlink("../../the-root/root.txt", path.join("sub/link-reentrant")).unwrap();
            // Steps above the root and back down into a sibling of the root, so it escapes.
            create_dir_all(scratch.path().join("sibling")).unwrap();
            File::create_new(scratch.path().join("sibling/root.txt"))
                .unwrap()
                .write_all(b"sibling")
                .unwrap();
            symlink("../../sibling/root.txt", path.join("sub/link-sideways")).unwrap();
            // Stays inside the root the whole way.
            symlink("../root.txt", path.join("sub/link-inside")).unwrap();
            // A target naming a file that literally contains a backslash.
            File::create_new(path.join("sub/a\\b.txt"))
                .unwrap()
                .write_all(b"backslash")
                .unwrap();
            symlink("a\\b.txt", path.join("sub/link-backslash")).unwrap();

            let root = canonicalize_to_rcstr(&path).unwrap();

            #[turbo_tasks::function(operation, root)]
            async fn assert_operation(
                fs: ResolvedVc<DiskFileSystem>,
                root_path: FileSystemPath,
            ) -> anyhow::Result<()> {
                let reentrant = fs.read_link(root_path.join("sub/link-reentrant")?).await?;
                assert_eq!(
                    *reentrant,
                    LinkContent::Link {
                        target: LinkTarget::Relative {
                            raw: rcstr!("../../the-root/root.txt"),
                            resolved: root_path.join("root.txt")?,
                        },
                    }
                );

                // sub/link-sideways -> ../../sibling/root.txt, which steps above the root and down
                // into a sibling, so it genuinely ends outside.
                let sideways = fs.read_link(root_path.join("sub/link-sideways")?).await?;
                assert!(matches!(
                    &*sideways,
                    LinkContent::Invalid{reason}
                        if reason == "the symlink target leaves the configured filesystem roots"
                ));

                // `\` is a legal filename character on unix, so a raw target may contain one. It
                // must not be treated as a separator, and must not trip
                // `join_path`'s debug assertion.
                let backslash_path = root_path.join("sub/link-backslash")?;
                let backslash = fs.read_link(backslash_path.clone()).await?;
                assert_eq!(
                    *backslash,
                    LinkContent::Link {
                        target: LinkTarget::Relative {
                            raw: rcstr!("a\\b.txt"),
                            resolved: root_path.join("sub/a\\b.txt")?,
                        },
                    }
                );

                // A relative target that stays within the root throughout is still fine.
                let inside_path = root_path.join("sub/link-inside")?;
                let inside = fs.read_link(inside_path.clone()).await?;
                let LinkContent::Link { target } = &*inside else {
                    anyhow::bail!("expected a valid link, got {inside:?}");
                };
                assert_eq!(
                    *target,
                    LinkTarget::Relative {
                        raw: rcstr!("../root.txt"),
                        resolved: root_path.join("root.txt")?,
                    }
                );
                assert_eq!(target.target_type().await?, FileSystemEntryType::File,);

                Ok(())
            }

            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));
            tt.run_once(async move {
                let fs = disk_file_system_operation(root)
                    .resolve()
                    .strongly_consistent()
                    .await?;
                let root_path = disk_file_system_root(fs);

                assert_operation(fs, root_path)
                    .read_strongly_consistent()
                    .await?;

                anyhow::Ok(())
            })
            .await
            .unwrap();

            tt.stop_and_wait().await;
        }

        #[cfg(unix)]
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_read_relative_symlink() {
            use std::os::unix::fs::symlink;

            let scratch = tempfile::tempdir().unwrap();
            let path = scratch.path().to_owned();

            // root.txt
            // sub/foo.txt
            // sub/link-sibling -> foo.txt
            // sub/link-parent  -> ../root.txt
            create_dir_all(path.join("sub")).unwrap();
            File::create_new(path.join("root.txt"))
                .unwrap()
                .write_all(b"root")
                .unwrap();
            File::create_new(path.join("sub/foo.txt"))
                .unwrap()
                .write_all(b"foo")
                .unwrap();
            symlink("foo.txt", path.join("sub/link-sibling")).unwrap();
            symlink("../root.txt", path.join("sub/link-parent")).unwrap();

            let root: RcStr = path.to_str().unwrap().into();

            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));

            tt.run_once(async move {
                let fs = disk_file_system_operation(root)
                    .resolve()
                    .strongly_consistent()
                    .await?;
                let root_path = disk_file_system_root(fs);

                assert_read_relative_symlink_operation(fs, root_path)
                    .read_strongly_consistent()
                    .await?;

                anyhow::Ok(())
            })
            .await
            .unwrap();
        }

        #[cfg(unix)]
        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_read_absolute_symlink_slow_path() {
            use std::os::unix::fs::symlink;

            let scratch = tempfile::tempdir().unwrap();
            let path = scratch.path().to_owned();

            // real-root/foo.txt                     (the filesystem root's contents)
            // alias -> real-root                    (a differently-spelled path to the fs root)
            // outside.txt                           (outside of the fs root)
            // real-root/link-via-alias -> <scratch>/alias/foo.txt
            // real-root/link-outside   -> <scratch>/outside.txt
            let real_root = path.join("real-root");
            create_dir_all(&real_root).unwrap();
            File::create_new(real_root.join("foo.txt"))
                .unwrap()
                .write_all(b"foo")
                .unwrap();
            File::create_new(path.join("outside.txt"))
                .unwrap()
                .write_all(b"outside")
                .unwrap();
            symlink(&real_root, path.join("alias")).unwrap();
            symlink(path.join("alias/foo.txt"), real_root.join("link-via-alias")).unwrap();
            symlink(path.join("outside.txt"), real_root.join("link-outside")).unwrap();

            // `DiskFileSystem::new` requires a canonicalized root. The raw targets above are
            // spelled via the un-canonicalized `scratch` path and the `alias` symlink, so they
            // never lexically match the root and must take the slow path.
            let root = canonicalize_to_rcstr(&real_root).unwrap();

            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));

            /// An absolute symlink target uses a symlinked alias of the root, so lexically
            /// stripping the prefix from the target does not work. `read_link`'s slow path must
            /// map it into the filesystem root, and must reject targets that are outside of the
            /// root.
            #[turbo_tasks::function(operation, root)]
            async fn assert_read_absolute_symlink_slow_path_operation(
                fs: ResolvedVc<DiskFileSystem>,
                root_path: FileSystemPath,
            ) -> anyhow::Result<()> {
                // link-via-alias -> <scratch>/alias/foo.txt  (resolves to <fs root>/foo.txt)
                let via_alias = fs.read_link(root_path.join("link-via-alias")?).await?;
                assert!(matches!(
                    &*via_alias,
                    LinkContent::Link {
                        target: LinkTarget::Absolute { resolved, .. },
                    } if resolved == &root_path.join("foo.txt")?
                ));

                // link-outside -> <scratch>/outside.txt  (outside of the fs root)
                let outside = fs.read_link(root_path.join("link-outside")?).await?;
                assert!(matches!(
                    &*outside,
                    LinkContent::Invalid { reason}
                        if reason.contains("leaves the filesystem root")
                ));

                Ok(())
            }

            tt.run_once(async move {
                let fs = disk_file_system_operation(root)
                    .resolve()
                    .strongly_consistent()
                    .await?;
                let root_path = disk_file_system_root(fs);

                assert_read_absolute_symlink_slow_path_operation(fs, root_path)
                    .read_strongly_consistent()
                    .await?;

                anyhow::Ok(())
            })
            .await
            .unwrap();
        }

        const STRESS_ITERATIONS: usize = 100;
        const STRESS_PARALLELISM: usize = 8;
        const STRESS_TARGET_COUNT: usize = 20;
        const STRESS_SYMLINK_COUNT: usize = 16;

        #[turbo_tasks::function(operation, root)]
        fn disk_file_system_operation(fs_root: RcStr) -> Vc<DiskFileSystem> {
            DiskFileSystem::new(rcstr!("test"), Vc::cell(fs_root))
        }

        fn disk_file_system_root(fs: ResolvedVc<DiskFileSystem>) -> FileSystemPath {
            FileSystemPath {
                fs: ResolvedVc::upcast(fs),
                path: rcstr!(""),
            }
        }

        #[turbo_tasks::function(operation, root)]
        async fn write_symlink_stress_batch(
            fs: ResolvedVc<DiskFileSystem>,
            symlinks_dir: FileSystemPath,
            updates: Vec<(usize, usize)>,
        ) -> anyhow::Result<()> {
            use turbo_tasks::TryJoinIterExt;

            updates
                .into_iter()
                .map(|(symlink_idx, target_idx)| {
                    let target = RcStr::from(format!("../_targets/{target_idx}"));
                    let symlink_path = symlinks_dir.join(&symlink_idx.to_string()).unwrap();
                    let target = symlinks_dir.join(&target).unwrap();
                    async move {
                        fs.write_link(
                            symlink_path,
                            WriteLinkContent {
                                target,
                                target_type: WriteLinkTargetType::DirectoryOrJunctionPoint,
                            }
                            .cell(),
                        )
                        .await
                    }
                })
                .try_join()
                .await?;
            Ok(())
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_symlink_stress() {
            let scratch = tempfile::tempdir().unwrap();
            let path = scratch.path().to_owned();

            let targets_dir = path.join("_targets");
            create_dir_all(&targets_dir).unwrap();
            for i in 0..STRESS_TARGET_COUNT {
                create_dir_all(targets_dir.join(i.to_string())).unwrap();
            }
            create_dir_all(path.join("_symlinks")).unwrap();

            let root = RcStr::from(path.to_str().unwrap());

            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));

            tt.run_once(async move {
                let fs = disk_file_system_operation(root)
                    .resolve()
                    .strongly_consistent()
                    .await?;
                let root_path = disk_file_system_root(fs);
                let symlinks_dir = root_path.join("_symlinks")?;

                let initial_updates: Vec<(usize, usize)> =
                    (0..STRESS_SYMLINK_COUNT).map(|i| (i, 0)).collect();
                read_strongly_consistent_and_apply_effects(
                    extract_effects_operation(write_symlink_stress_batch(
                        fs,
                        symlinks_dir.clone(),
                        initial_updates,
                    )),
                    |e| e,
                )
                .await?;

                let mut rng = rand::rngs::SmallRng::seed_from_u64(0);
                for _ in 0..STRESS_ITERATIONS {
                    let mut updates_map = rustc_hash::FxHashMap::default();
                    for _ in 0..STRESS_PARALLELISM {
                        let symlink_idx = rng.random_range(0..STRESS_SYMLINK_COUNT);
                        let target_idx = rng.random_range(0..STRESS_TARGET_COUNT);
                        updates_map.insert(symlink_idx, target_idx);
                    }
                    let updates: Vec<(usize, usize)> = updates_map.into_iter().collect();

                    read_strongly_consistent_and_apply_effects(
                        extract_effects_operation(write_symlink_stress_batch(
                            fs,
                            symlinks_dir.clone(),
                            updates,
                        )),
                        |e| e,
                    )
                    .await?;
                }

                anyhow::Ok(())
            })
            .await
            .unwrap();

            tt.stop_and_wait().await;
        }
    }

    // Tests helpers for denied_path tests
    #[cfg(test)]
    mod denied_path_tests {
        use std::{
            fs::{File, create_dir_all, read_to_string},
            io::Write,
            path::Path,
        };

        use turbo_rcstr::{RcStr, rcstr};
        use turbo_tasks::{Effects, Vc, read_strongly_consistent_and_apply_effects, take_effects};
        use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

        use crate::{
            DirectoryContent, DiskFileSystem, DiskFileSystemMap, DiskWatcherConfig,
            File as TurboFile, FileContent, FileSystem, FileSystemPath,
            glob::{Glob, GlobOptions},
        };

        /// Helper to set up a test filesystem with denied_path
        /// Creates the filesystem structure on disk and returns paths
        fn setup_test_fs() -> (tempfile::TempDir, RcStr, RcStr) {
            let scratch = tempfile::tempdir().unwrap();
            let path = scratch.path();

            // Create standard test structure:
            // /allowed_file.txt
            // /allowed_dir/file.txt
            // /other_file.txt
            // /denied_dir/secret.txt
            // /denied_dir/nested/deep.txt
            File::create_new(path.join("allowed_file.txt"))
                .unwrap()
                .write_all(b"allowed content")
                .unwrap();

            create_dir_all(path.join("allowed_dir")).unwrap();
            File::create_new(path.join("allowed_dir/file.txt"))
                .unwrap()
                .write_all(b"allowed dir content")
                .unwrap();

            File::create_new(path.join("other_file.txt"))
                .unwrap()
                .write_all(b"other content")
                .unwrap();

            create_dir_all(path.join("denied_dir/nested")).unwrap();
            File::create_new(path.join("denied_dir/secret.txt"))
                .unwrap()
                .write_all(b"secret content")
                .unwrap();
            File::create_new(path.join("denied_dir/nested/deep.txt"))
                .unwrap()
                .write_all(b"deep secret")
                .unwrap();

            let root = RcStr::from(path.to_str().unwrap());
            // denied_path should be relative to root, using unix separators
            let denied_path = rcstr!("denied_dir");

            (scratch, root, denied_path)
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_denied_path_read() {
            #[turbo_tasks::function(operation, root)]
            async fn test_operation(root: RcStr, denied_path: RcStr) -> anyhow::Result<()> {
                let fs = DiskFileSystem::new_with_options(
                    rcstr!("test"),
                    Vc::cell(root),
                    vec![denied_path],
                    DiskWatcherConfig::default(),
                    DiskFileSystemMap::empty(),
                );
                let root_path = fs.root().await?;

                // Test 1: Reading allowed file should work
                let allowed_file = root_path.join("allowed_file.txt")?;
                let content = allowed_file.read().await?;
                assert!(
                    matches!(&*content, FileContent::Content(_)),
                    "allowed file should be readable"
                );

                // Test 2: Direct read of denied file should return NotFound
                let denied_file = root_path.join("denied_dir/secret.txt")?;
                let content = denied_file.read().await?;
                assert!(
                    matches!(&*content, FileContent::NotFound),
                    "denied file should return NotFound, got {:?}",
                    content
                );

                // Test 3: Reading nested denied file should return NotFound
                let nested_denied = root_path.join("denied_dir/nested/deep.txt")?;
                let content = nested_denied.read().await?;
                assert!(
                    matches!(&*content, FileContent::NotFound),
                    "nested denied file should return NotFound"
                );

                // Test 4: Reading the denied directory itself should return NotFound
                let denied_dir = root_path.join("denied_dir")?;
                let content = denied_dir.read().await?;
                assert!(
                    matches!(&*content, FileContent::NotFound),
                    "denied directory should return NotFound"
                );

                Ok(())
            }

            let (_scratch, root, denied_path) = setup_test_fs();
            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));
            tt.run_once(async {
                test_operation(root, denied_path)
                    .read_strongly_consistent()
                    .await?;

                anyhow::Ok(())
            })
            .await
            .unwrap();
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_denied_path_read_dir() {
            #[turbo_tasks::function(operation, root)]
            async fn test_operation(root: RcStr, denied_path: RcStr) -> anyhow::Result<()> {
                let fs = DiskFileSystem::new_with_options(
                    rcstr!("test"),
                    Vc::cell(root),
                    vec![denied_path],
                    DiskWatcherConfig::default(),
                    DiskFileSystemMap::empty(),
                );
                let root_path = fs.root().await?;

                // Test: read_dir on root should not include denied_dir
                // DETERMINISM: Only key presence and absence are checked.
                let dir_content = root_path.read_dir().await?;
                match &*dir_content {
                    DirectoryContent::Entries(entries) => {
                        assert!(
                            entries.contains_key(&rcstr!("allowed_dir")),
                            "allowed_dir should be visible"
                        );
                        assert!(
                            entries.contains_key(&rcstr!("other_file.txt")),
                            "other_file.txt should be visible"
                        );
                        assert!(
                            entries.contains_key(&rcstr!("allowed_file.txt")),
                            "allowed_file.txt should be visible"
                        );
                        assert!(
                            !entries.contains_key(&rcstr!("denied_dir")),
                            "denied_dir should NOT be visible in read_dir"
                        );
                    }
                    DirectoryContent::NotFound => panic!("root directory should exist"),
                }

                // Test: read_dir on denied_dir should return NotFound
                let denied_dir = root_path.join("denied_dir")?;
                // DETERMINISM: Only NotFound is asserted; no entries are enumerated.
                let dir_content = denied_dir.read_dir().await?;
                assert!(
                    matches!(&*dir_content, DirectoryContent::NotFound),
                    "denied_dir read_dir should return NotFound"
                );

                Ok(())
            }

            let (_scratch, root, denied_path) = setup_test_fs();
            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));
            tt.run_once(async {
                test_operation(root, denied_path)
                    .read_strongly_consistent()
                    .await?;

                anyhow::Ok(())
            })
            .await
            .unwrap();
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_denied_path_read_glob() {
            #[turbo_tasks::function(operation, root)]
            async fn test_operation(root: RcStr, denied_path: RcStr) -> anyhow::Result<()> {
                let fs = DiskFileSystem::new_with_options(
                    rcstr!("test"),
                    Vc::cell(root),
                    vec![denied_path],
                    DiskWatcherConfig::default(),
                    DiskFileSystemMap::empty(),
                );
                let root_path = fs.root().await?;

                // Test: read_glob with ** should not reveal denied files
                let glob_result = root_path
                    .read_glob(Glob::new(rcstr!("**/*.txt"), GlobOptions::default()))
                    .await?;

                // Check top level results
                assert!(
                    glob_result.results.contains_key("allowed_file.txt"),
                    "allowed_file.txt should be found"
                );
                assert!(
                    glob_result.results.contains_key("other_file.txt"),
                    "other_file.txt should be found"
                );
                assert!(
                    !glob_result.results.contains_key("denied_dir"),
                    "denied_dir should NOT appear in glob results"
                );

                // Check that denied_dir doesn't appear in inner results
                assert!(
                    !glob_result.inner.contains_key("denied_dir"),
                    "denied_dir should NOT appear in glob inner results"
                );

                // Verify allowed_dir is present (to ensure we're not filtering everything)
                assert!(
                    glob_result.inner.contains_key("allowed_dir"),
                    "allowed_dir directory should be present"
                );
                let sub_inner = glob_result.inner.get("allowed_dir").unwrap().await?;
                assert!(
                    sub_inner.results.contains_key("file.txt"),
                    "allowed_dir/file.txt should be found"
                );

                Ok(())
            }

            let (_scratch, root, denied_path) = setup_test_fs();
            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));
            tt.run_once(async {
                test_operation(root, denied_path)
                    .read_strongly_consistent()
                    .await?;

                anyhow::Ok(())
            })
            .await
            .unwrap();
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_denied_path_write() {
            #[turbo_tasks::function(operation, root)]
            async fn write_file_operation(
                path: FileSystemPath,
                contents: RcStr,
            ) -> anyhow::Result<()> {
                path.write(
                    FileContent::Content(TurboFile::from_bytes(contents.to_string().into_bytes()))
                        .cell(),
                )
                .await?;
                Ok(())
            }

            /// Writes the allowed file and captures effects to be applied at
            /// the top level.
            #[turbo_tasks::function(operation, root)]
            async fn write_allowed_file_operation(
                root: RcStr,
                denied_path: RcStr,
                file_path: RcStr,
                contents: RcStr,
            ) -> anyhow::Result<Vc<Effects>> {
                let fs = DiskFileSystem::new_with_options(
                    rcstr!("test"),
                    Vc::cell(root),
                    vec![denied_path],
                    DiskWatcherConfig::default(),
                    DiskFileSystemMap::empty(),
                );
                let root_path = fs.root().await?;
                let allowed_file = root_path.join(&file_path)?;
                let write_op = write_file_operation(allowed_file, contents);
                write_op.read_strongly_consistent().await?;
                Ok(take_effects(write_op).await?.cell())
            }

            #[turbo_tasks::function(operation, root)]
            async fn test_denied_writes_operation(
                root: RcStr,
                denied_path: RcStr,
                denied_file: RcStr,
                nested_denied_file: RcStr,
            ) -> anyhow::Result<()> {
                let fs = DiskFileSystem::new_with_options(
                    rcstr!("test"),
                    Vc::cell(root),
                    vec![denied_path],
                    DiskWatcherConfig::default(),
                    DiskFileSystemMap::empty(),
                );
                let root_path = fs.root().await?;

                let path = root_path.join(&denied_file)?;
                let result = write_file_operation(path, rcstr!("forbidden"))
                    .read_strongly_consistent()
                    .await;
                assert!(
                    result.is_err(),
                    "writing to denied path should return an error"
                );

                let path = root_path.join(&nested_denied_file)?;
                let result = write_file_operation(path, rcstr!("nested"))
                    .read_strongly_consistent()
                    .await;
                assert!(
                    result.is_err(),
                    "writing to nested denied path should return an error"
                );

                Ok(())
            }

            let (_scratch, root, denied_path) = setup_test_fs();
            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));
            tt.run_once(async {
                const ALLOWED_FILE: &str = "allowed_dir/new_file.txt";
                const TEST_CONTENT: &str = "test content";

                // Test 1: Writing to allowed directory should work
                let effects_op = write_allowed_file_operation(
                    root.clone(),
                    denied_path.clone(),
                    RcStr::from(ALLOWED_FILE),
                    RcStr::from(TEST_CONTENT),
                );
                read_strongly_consistent_and_apply_effects(effects_op, |e| e).await?;

                // Verify the file was written to disk
                let content = read_to_string(Path::new(root.as_str()).join(ALLOWED_FILE))?;
                assert_eq!(content, TEST_CONTENT, "allowed file write should succeed");

                // Tests 2 & 3: Writing to denied paths should fail
                test_denied_writes_operation(
                    root,
                    denied_path,
                    RcStr::from("denied_dir/forbidden.txt"),
                    RcStr::from("denied_dir/nested/file.txt"),
                )
                .read_strongly_consistent()
                .await?;

                anyhow::Ok(())
            })
            .await
            .unwrap();
        }
    }

    #[cfg(unix)]
    mod atomic_write_tests {
        use std::{
            fs::{metadata, read_to_string},
            io::{Read, Seek},
            os::unix::fs::MetadataExt,
        };

        use turbo_rcstr::{RcStr, rcstr};
        use turbo_tasks::{Effects, Vc, read_strongly_consistent_and_apply_effects, take_effects};
        use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

        use crate::{DiskFileSystem, File as TurboFile, FileContent, FileSystem, FileSystemPath};

        #[turbo_tasks::function(operation, root)]
        async fn write_file_operation(
            path: FileSystemPath,
            contents: RcStr,
            atomic: bool,
        ) -> anyhow::Result<()> {
            let mut file = TurboFile::from_bytes(contents.to_string().into_bytes());
            if atomic {
                file = file.with_atomic_write();
            }
            path.write(FileContent::Content(file).cell()).await?;
            Ok(())
        }

        #[turbo_tasks::function(operation, root)]
        async fn write_effects_operation(
            root: RcStr,
            contents: RcStr,
            atomic: bool,
        ) -> anyhow::Result<Vc<Effects>> {
            let fs = DiskFileSystem::new(rcstr!("test"), Vc::cell(root));
            let path = fs.root().await?.join("file.txt")?;
            let write_op = write_file_operation(path, contents, atomic);
            write_op.read_strongly_consistent().await?;
            Ok(take_effects(write_op).await?.cell())
        }

        #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
        async fn test_atomic_write_replaces_file() {
            let scratch = tempfile::tempdir().unwrap();
            let root_path = std::fs::canonicalize(scratch.path()).unwrap();
            let file_path = root_path.join("file.txt");
            let root = RcStr::from(root_path.to_str().unwrap());

            let tt = turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
                BackendOptions::default(),
                noop_backing_storage(),
            ));
            tt.run_once(async move {
                let write = async |contents: &str, atomic: bool| {
                    read_strongly_consistent_and_apply_effects(
                        write_effects_operation(root.clone(), RcStr::from(contents), atomic),
                        |e| e,
                    )
                    .await
                };

                write("v1", false).await?;
                let inode = metadata(&file_path)?.ino();

                // A plain write truncates the file in place.
                write("v2", false).await?;
                assert_eq!(metadata(&file_path)?.ino(), inode);

                // An atomic write replaces the file, so a reader that opened the previous file
                // keeps reading the previous content.
                let mut reader = std::fs::File::open(&file_path)?;
                write("v3", true).await?;
                let replaced_inode = metadata(&file_path)?.ino();
                assert_ne!(replaced_inode, inode);
                assert_eq!(read_to_string(&file_path)?, "v3");
                let mut previous = String::new();
                reader.rewind()?;
                reader.read_to_string(&mut previous)?;
                assert_eq!(previous, "v2");

                // Unchanged content is not rewritten, even though the atomic write flag is not
                // stored on disk.
                write("v3", true).await?;
                assert_eq!(metadata(&file_path)?.ino(), replaced_inode);

                anyhow::Ok(())
            })
            .await
            .unwrap();
        }
    }
}
