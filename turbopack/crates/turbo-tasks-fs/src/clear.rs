//! An effect that removes the entries of a directory that a list of effects doesn't write. See
//! [`DiskFileSystem::with_clear_effect`].

use std::{
    any::Any,
    collections::hash_map::Entry,
    ffi::OsString,
    fs::FileType,
    io::{self, ErrorKind},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use anyhow::{Context, Result};
use async_trait::async_trait;
use futures::{
    FutureExt,
    future::{BoxFuture, join_all},
};
use rustc_hash::FxHashMap;
use tracing::Instrument;
use turbo_rcstr::RcStr;
use turbo_tasks::{ApplyError, CapturedEffect, CapturedEffects, Effects, NonLocalValue};

use crate::{
    DiskFileSystem, FileSystemPath,
    disk::{
        CapturedWriteEffect, CapturedWriteLinkEffect, ConcurrencyLimitedExt, DiskFileSystemInner,
    },
    error::AnyhowWrapper,
    retry::retry_blocking,
};

impl DiskFileSystem {
    /// Returns `effects` plus an effect that removes all entries in `dir` that the effects don't
    /// write (e.g. output of a previous session), which is applied together with (and
    /// concurrently to) the effects.
    ///
    /// Kept are:
    /// - the paths written (or removed) by the write and link effects of this filesystem in
    ///   `effects`, including writes that are skipped because the file already has the content,
    /// - `keep`: paths relative to `dir`, using `/` as separator, of entries that are left
    ///   untouched as a whole (directories are neither traversed nor removed),
    /// - the ancestor directories of both, which are traversed.
    ///
    /// Everything else is removed: files and links (which are never followed), and directories
    /// as a whole. As the ancestor directories of written paths are never removed, this can run
    /// concurrently to the writes. `dir` itself is never removed.
    ///
    /// On Windows and macOS, whose file systems are case-insensitive by default, entries are also
    /// matched after lowercasing their names (a fallback that covers the common case-only
    /// differences, not every equivalence a file system applies, such as Unicode normalization):
    /// an entry matching a kept path (or one of its ancestors) is treated like that path, and a
    /// kept path wins over a traversed one. Otherwise, after a case-only rename, the directory
    /// that receives the writes (which still has the previous spelling) would be removed.
    ///
    /// The paths are only collected when the effect is applied, and are not retained afterwards.
    pub fn with_clear_effect(
        &self,
        effects: &Effects,
        dir: &FileSystemPath,
        keep: Arc<Vec<RcStr>>,
    ) -> Effects {
        self.with_clear_effect_inner(effects, dir, keep, cfg!(any(windows, target_os = "macos")))
    }

    fn with_clear_effect_inner(
        &self,
        effects: &Effects,
        dir: &FileSystemPath,
        keep: Arc<Vec<RcStr>>,
        case_insensitive: bool,
    ) -> Effects {
        effects.with_additional_effect(Box::new(ClearEffect {
            inner: self.inner.clone(),
            dir: Arc::new(self.to_sys_path_raw(dir)),
            keep,
            effects: effects.captured(),
            case_insensitive,
        }))
    }
}

/// See [`DiskFileSystem::with_clear_effect`].
#[derive(NonLocalValue)]
struct ClearEffect {
    inner: Arc<DiskFileSystemInner>,
    dir: Arc<PathBuf>,
    /// Paths relative to `dir`, using `/` as separator.
    keep: Arc<Vec<RcStr>>,
    /// The effects applied together with this one.
    effects: CapturedEffects,
    /// Whether entries are also matched case-insensitively.
    case_insensitive: bool,
}

#[async_trait]
impl CapturedEffect for ClearEffect {
    fn key(&self) -> Box<[u8]> {
        // File effects use the absolute path as key, which never contains a NUL byte.
        const PREFIX: &[u8] = b"\0clear\0";
        let dir = self.dir.as_os_str().as_encoded_bytes();
        let mut key = Vec::with_capacity(PREFIX.len() + dir.len());
        key.extend_from_slice(PREFIX);
        key.extend_from_slice(dir);
        // The capacity is exact, so this doesn't reallocate.
        key.into_boxed_slice()
    }

    fn value_hash(&self) -> u128 {
        // Never deduplicated against an earlier application: other entries might have been
        // created in the meantime.
        0
    }

    async fn apply(&self) -> Result<(), ApplyError> {
        let span = tracing::info_span!(
            "remove unwritten entries",
            removed_files = tracing::field::Empty,
            removed_directories = tracing::field::Empty
        );
        async {
            let state = self.state();
            let result = clear_dir(&state, (*self.dir).clone()).await;
            span.record("removed_files", state.removed_files.load(Ordering::Relaxed));
            span.record(
                "removed_directories",
                state.removed_directories.load(Ordering::Relaxed),
            );
            result
        }
        .instrument(span.clone())
        .await
        .map_err(|err| ApplyError::Failed(Arc::new(AnyhowWrapper::from(err))))
    }
}

impl ClearEffect {
    /// The paths that are kept as a whole, relative to `dir`: the paths written (or removed) by
    /// the effects, and the `keep` paths. They borrow from the effects and from `keep`.
    fn kept_paths(&self) -> impl Iterator<Item = &Path> {
        let written = self.effects.iter().filter_map(|effect| {
            let effect: &dyn Any = effect;
            let (full_path, inner) =
                if let Some(effect) = effect.downcast_ref::<CapturedWriteEffect>() {
                    (&effect.full_path, &effect.inner)
                } else {
                    let effect = effect.downcast_ref::<CapturedWriteLinkEffect>()?;
                    (&effect.full_path, &effect.inner)
                };
            if !Arc::ptr_eq(inner, &self.inner) {
                return None;
            }
            full_path
                .strip_prefix(&*self.dir)
                .ok()
                .filter(|relative| !relative.as_os_str().is_empty())
        });
        // `Path` treats `/` as a separator on all platforms.
        let keep = self.keep.iter().map(|path| Path::new(path.as_str()));
        written.chain(keep)
    }

    /// Collects the kept paths and their ancestors. The paths are shared with the effects and
    /// with `keep`, not copied.
    fn state(&self) -> ClearState<'_> {
        let mut paths = FxHashMap::default();
        for path in self.kept_paths() {
            paths.insert(path, PathKind::Kept);
        }
        for path in self.kept_paths() {
            for ancestor in path.ancestors().skip(1) {
                if ancestor.as_os_str().is_empty() {
                    break;
                }
                match paths.entry(ancestor) {
                    Entry::Vacant(entry) => {
                        entry.insert(PathKind::Ancestor);
                    }
                    // Its ancestors have been added already.
                    Entry::Occupied(entry) if *entry.get() == PathKind::Ancestor => break,
                    // A kept path stays kept as a whole. When a written path is in the way of
                    // another written path, the write replaces it.
                    Entry::Occupied(_) => {}
                }
            }
        }
        let folded_paths = self.case_insensitive.then(|| {
            let mut folded_paths = FxHashMap::default();
            for (path, &kind) in &paths {
                match folded_paths.entry(fold_case(path)) {
                    Entry::Vacant(entry) => {
                        entry.insert(kind);
                    }
                    // When paths that only differ in case are kept and traversed, keep the entry
                    // as a whole: traversing it could remove the content of the kept path.
                    Entry::Occupied(mut entry) => {
                        if kind == PathKind::Kept {
                            entry.insert(PathKind::Kept);
                        }
                    }
                }
            }
            folded_paths
        });
        ClearState {
            inner: &self.inner,
            dir: &self.dir,
            paths,
            folded_paths,
            removed_files: AtomicUsize::new(0),
            removed_directories: AtomicUsize::new(0),
        }
    }
}

/// A case-insensitive key for a relative path: its lowercase components, separated by `/`.
fn fold_case(path: &Path) -> String {
    let mut folded = String::new();
    for component in path.components() {
        if !folded.is_empty() {
            folded.push('/');
        }
        folded.push_str(&component.as_os_str().to_string_lossy().to_lowercase());
    }
    folded
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PathKind {
    /// The entry is left untouched as a whole.
    Kept,
    /// The entry is the ancestor directory of a kept path, and is traversed.
    Ancestor,
}

struct ClearState<'a> {
    inner: &'a DiskFileSystemInner,
    /// The cleared directory.
    dir: &'a Path,
    /// The kept paths and their ancestors, relative to `dir`.
    paths: FxHashMap<&'a Path, PathKind>,
    /// When matching case-insensitively, `paths` with [`fold_case`] keys. Used unless an entry is
    /// kept exactly.
    folded_paths: Option<FxHashMap<String, PathKind>>,
    removed_files: AtomicUsize,
    removed_directories: AtomicUsize,
}

/// Clears `dir`.
///
/// The entries of a directory, including traversed subdirectories, are handled concurrently. All
/// of them are awaited, even when an error occurs, so no removal continues after this returns.
/// File system operations are limited by the semaphores of the file system.
fn clear_dir<'a>(state: &'a ClearState<'a>, dir: PathBuf) -> BoxFuture<'a, Result<()>> {
    async move {
        let entries = match read_dir(&dir)
            .concurrency_limited(&state.inner.read_semaphore)
            .await
        {
            Ok(entries) => entries,
            // Nothing to clear.
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
            Err(err) => {
                return Err(err).with_context(|| format!("reading directory {dir:?} failed"));
            }
        };
        // Reports the first error.
        join_all(
            entries
                .into_iter()
                .map(|(name, file_type)| clear_entry(state, dir.join(name), file_type)),
        )
        .await
        .into_iter()
        .collect()
    }
    .boxed()
}

/// Removes the entry at `path`, unless it is kept, or traverses it if it is an ancestor of a
/// kept path.
async fn clear_entry(state: &ClearState<'_>, path: PathBuf, file_type: FileType) -> Result<()> {
    let relative = path
        .strip_prefix(state.dir)
        .with_context(|| format!("{path:?} is not in {:?}", state.dir))?;
    // `file_type` comes from `read_dir`, so it doesn't follow links: links are removed, not their
    // targets.
    let kind = match (state.paths.get(relative).copied(), &state.folded_paths) {
        (Some(PathKind::Kept), _) => Some(PathKind::Kept),
        // The folded paths include the exact path, and prefer a kept path that only differs in
        // case over a traversed one.
        (_, Some(folded_paths)) => folded_paths.get(&fold_case(relative)).copied(),
        (kind, None) => kind,
    };
    match kind {
        Some(PathKind::Kept) => Ok(()),
        Some(PathKind::Ancestor) if file_type.is_dir() => clear_dir(state, path).await,
        // A file or a link where a directory is written: the write replaces it.
        Some(PathKind::Ancestor) => Ok(()),
        None if file_type.is_dir() => {
            remove_dir_all(state.inner, &path).await?;
            state.removed_directories.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
        None => {
            remove(state.inner, &path, is_dir_link(&path, file_type)).await?;
            state.removed_files.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
    }
}

/// Lists the entries of `dir`. Names are kept as `OsString`, so entries whose name isn't valid
/// Unicode are handled (and removed) like any other entry.
async fn read_dir(dir: &Path) -> io::Result<Vec<(OsString, FileType)>> {
    retry_blocking(|| {
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            match entry.file_type() {
                Ok(file_type) => entries.push((entry.file_name(), file_type)),
                // The entry may have been removed concurrently.
                Err(err) if err.kind() == ErrorKind::NotFound => {}
                Err(err) => return Err(err),
            }
        }
        Ok(entries)
    })
    .await
}

/// Directory symlinks and junction points need to be removed with `remove_dir` on Windows.
#[cfg(windows)]
fn is_dir_link(path: &Path, file_type: FileType) -> bool {
    use std::os::windows::fs::FileTypeExt;
    file_type.is_symlink_dir()
        || (file_type.is_symlink() && crate::windows::is_link_junction_point(path).unwrap_or(false))
}

#[cfg(not(windows))]
fn is_dir_link(_path: &Path, _file_type: FileType) -> bool {
    false
}

async fn remove(inner: &DiskFileSystemInner, path: &Path, is_dir_link: bool) -> Result<()> {
    retry_blocking(|| {
        if is_dir_link {
            std::fs::remove_dir(path)
        } else {
            std::fs::remove_file(path)
        }
    })
    .concurrency_limited(&inner.write_semaphore)
    .await
    .or_else(ignore_not_found)
    .with_context(|| format!("removing {path:?} failed"))
}

/// Removes a directory with its content. Links inside of it are removed, not followed.
async fn remove_dir_all(inner: &DiskFileSystemInner, path: &Path) -> Result<()> {
    retry_blocking(|| std::fs::remove_dir_all(path))
        .concurrency_limited(&inner.write_semaphore)
        .await
        .or_else(ignore_not_found)
        .with_context(|| format!("removing directory {path:?} failed"))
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
    use std::{fs, path::Path, sync::Arc};

    use turbo_rcstr::{RcStr, rcstr};
    use turbo_tasks::{Effects, Vc, read_strongly_consistent_and_apply_effects, take_effects};
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

    use crate::{
        DiskFileSystem, DiskFileSystemMap, DiskWatcherConfig, File, FileContent, FileSystem,
        FileSystemPath,
    };

    /// A turbo-tasks function, so that all callers share the same filesystem instance.
    #[turbo_tasks::function]
    fn test_fs(root: RcStr) -> Vc<DiskFileSystem> {
        DiskFileSystem::new_with_options(
            rcstr!("test"),
            Vc::cell(root),
            Vec::new(),
            DiskWatcherConfig::default(),
            DiskFileSystemMap::empty(),
        )
    }

    /// Writes `content` to `path` in the output directory, or removes it if `content` is empty.
    fn write(out: &FileSystemPath, path: &str, content: &str) -> anyhow::Result<Vc<()>> {
        let content = if content.is_empty() {
            FileContent::NotFound
        } else {
            FileContent::Content(File::from_bytes(content.as_bytes().to_vec()))
        };
        Ok(out.join(path)?.write(content.cell()))
    }

    #[turbo_tasks::function(operation, root)]
    async fn write_outputs_operation(root: RcStr, conflicting: bool) -> anyhow::Result<()> {
        let out = test_fs(root).root().await?.join("out")?;
        // a new file in an existing directory
        write(&out, "server/new.js", "new")?.await?;
        // a file that already exists with the same content: the write is skipped
        write(&out, "server/unchanged.js", "unchanged")?.await?;
        // a file that already exists with different content
        write(&out, "server/changed.js", "changed")?.await?;
        // a file in a new directory
        write(&out, "static/new-dir/a.js", "a")?.await?;
        // a new file in a directory that only contains stale files
        write(&out, "static/chunks/a.js", "a")?.await?;
        // a file that is removed
        write(&out, "server/removed.js", "")?.await?;
        if conflicting {
            write(&out, "server/new.js", "conflicting")?.await?;
        }
        Ok(())
    }

    #[turbo_tasks::function(operation, root)]
    async fn write_outputs_with_clear_effect_operation(
        root: RcStr,
        keep: Vec<RcStr>,
        conflicting: bool,
        case_insensitive: bool,
    ) -> anyhow::Result<Vc<Effects>> {
        let op = write_outputs_operation(root.clone(), conflicting);
        op.read_strongly_consistent().await?;
        let effects = take_effects(op).await?;
        let fs = test_fs(root.clone()).await?;
        let out = test_fs(root).root().await?.join("out")?;
        Ok(fs
            .with_clear_effect_inner(&effects, &out, Arc::new(keep), case_insensitive)
            .cell())
    }

    fn write_file(path: &Path, content: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn list(dir: &Path, prefix: &str, result: &mut Vec<String>) {
        let mut entries: Vec<_> = fs::read_dir(dir).unwrap().map(|e| e.unwrap()).collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = format!("{prefix}{}", entry.file_name().to_str().unwrap());
            if entry.file_type().unwrap().is_dir() {
                result.push(format!("{name}/"));
                list(&entry.path(), &format!("{name}/"), result);
            } else {
                result.push(name);
            }
        }
    }

    fn list_out(out: &Path) -> Vec<String> {
        let mut entries = Vec::new();
        list(out, "", &mut entries);
        entries
    }

    fn new_turbo_tasks() -> std::sync::Arc<turbo_tasks::TurboTasks<TurboTasksBackend>> {
        turbo_tasks::TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ))
    }

    /// Removes everything that is not written, kept, or an ancestor of either, concurrently to
    /// applying the writes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn removes_unwritten_entries() {
        let scratch = tempfile::tempdir().unwrap();
        let root_path = scratch.path();
        let out = root_path.join("out");
        // Output of a previous session
        write_file(&out.join("server/unchanged.js"), "unchanged");
        write_file(&out.join("server/changed.js"), "previous");
        write_file(&out.join("server/removed.js"), "removed");
        write_file(&out.join("server/stale.js"), "stale");
        write_file(&out.join("server/stale-dir/nested/stale.js"), "stale");
        write_file(&out.join("static/chunks/stale.js"), "stale");
        write_file(&out.join("stale-top-level.json"), "stale");
        // Entries whose names start with the name of a written entry
        write_file(&out.join("server/new.js.map"), "stale");
        write_file(&out.join("static/new-dir-stale/a.js"), "stale");
        write_file(&out.join("static/new-dir.js"), "stale");
        fs::create_dir_all(out.join("stale-empty-dir")).unwrap();
        // Kept as a whole, including files that are not written
        write_file(&out.join("cache/data"), "cache");
        write_file(&out.join("cache/nested/data"), "cache");
        fs::create_dir_all(out.join("kept-empty-dir")).unwrap();
        // A kept nested directory: its unwritten siblings are still removed
        write_file(&out.join("static/kept/data"), "kept");
        write_file(&out.join("static/stale-sibling.js"), "stale");
        // A kept entry in a directory without any written files
        write_file(&out.join("deep/kept/data"), "kept");
        write_file(&out.join("deep/stale.js"), "stale");
        // A symlink to a directory outside of the output, which must not be followed
        let outside = root_path.join("outside");
        write_file(&outside.join("keep.txt"), "keep");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, out.join("server/link")).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::junction_point(&outside, out.join("server/link")).unwrap();

        let root = RcStr::from(root_path.to_str().unwrap());
        let unchanged_mtime = fs::metadata(out.join("server/unchanged.js"))
            .unwrap()
            .modified()
            .unwrap();
        let expected = vec![
            "cache/",
            "cache/data",
            "cache/nested/",
            "cache/nested/data",
            "deep/",
            "deep/kept/",
            "deep/kept/data",
            "kept-empty-dir/",
            "server/",
            "server/changed.js",
            "server/new.js",
            "server/unchanged.js",
            "static/",
            "static/chunks/",
            "static/chunks/a.js",
            "static/kept/",
            "static/kept/data",
            "static/new-dir/",
            "static/new-dir/a.js",
        ];
        let tt = new_turbo_tasks();
        tt.run_once({
            let out = out.clone();
            async move {
                let keep = vec![
                    rcstr!("cache"),
                    rcstr!("kept-empty-dir"),
                    rcstr!("static/kept"),
                    rcstr!("deep/kept"),
                ];
                read_strongly_consistent_and_apply_effects(
                    write_outputs_with_clear_effect_operation(
                        root.clone(),
                        keep.clone(),
                        false,
                        false,
                    ),
                    |e| e,
                )
                .await?;
                assert_eq!(list_out(&out), expected);

                // Applying again changes nothing.
                write_file(&out.join("server/stale-again.js"), "stale");
                read_strongly_consistent_and_apply_effects(
                    write_outputs_with_clear_effect_operation(root, keep, false, false),
                    |e| e,
                )
                .await?;
                assert_eq!(list_out(&out), expected);
                anyhow::Ok(())
            }
        })
        .await
        .unwrap();

        assert_eq!(
            fs::read_to_string(out.join("server/changed.js")).unwrap(),
            "changed"
        );
        assert_eq!(
            fs::read_to_string(outside.join("keep.txt")).unwrap(),
            "keep"
        );
        // The unchanged file was not rewritten.
        assert_eq!(
            fs::metadata(out.join("server/unchanged.js"))
                .unwrap()
                .modified()
                .unwrap(),
            unchanged_mtime
        );
    }

    /// When matching case-insensitively (the default on Windows and macOS), entries whose names
    /// only differ in case from a written or kept path, or one of their ancestors, are handled
    /// like that path, e.g. the previous spelling of a directory after a case-only rename. Linux
    /// file systems are case-sensitive, so the writes don't land in those entries here.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn matches_case_insensitively() {
        let scratch = tempfile::tempdir().unwrap();
        let root_path = scratch.path();
        let out = root_path.join("out");
        // The previous spelling of the `static/new-dir` directory: traversed
        write_file(&out.join("static/New-Dir/a.js"), "previous");
        write_file(&out.join("static/New-Dir/stale.js"), "stale");
        // The previous spelling of a written file: kept
        write_file(&out.join("server/New.js"), "previous");
        // A different spelling of a kept entry: kept as a whole
        write_file(&out.join("CACHE/data"), "cache");
        // A traversed directory whose different spelling is kept: kept as a whole
        write_file(&out.join("static/chunks/retained.js"), "retained");
        // Not matching any kept path: removed
        write_file(&out.join("server/STALE.js"), "stale");

        let root = RcStr::from(root_path.to_str().unwrap());
        let tt = new_turbo_tasks();
        tt.run_once({
            let out = out.clone();
            async move {
                read_strongly_consistent_and_apply_effects(
                    write_outputs_with_clear_effect_operation(
                        root,
                        vec![rcstr!("cache"), rcstr!("STATIC/CHUNKS")],
                        false,
                        true,
                    ),
                    |e| e,
                )
                .await?;
                assert_eq!(
                    list_out(&out),
                    vec![
                        "CACHE/",
                        "CACHE/data",
                        "server/",
                        "server/New.js",
                        "server/changed.js",
                        "server/new.js",
                        "server/unchanged.js",
                        "static/",
                        "static/New-Dir/",
                        "static/New-Dir/a.js",
                        "static/chunks/",
                        "static/chunks/a.js",
                        "static/chunks/retained.js",
                        "static/new-dir/",
                        "static/new-dir/a.js",
                    ]
                );
                anyhow::Ok(())
            }
        })
        .await
        .unwrap();
    }

    /// Entries whose names aren't valid Unicode are removed like any other entry. (macOS file
    /// systems reject such names, and Windows file names can't be created from arbitrary bytes.)
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn removes_entries_with_non_unicode_names() {
        use std::{ffi::OsStr, os::unix::ffi::OsStrExt};

        let scratch = tempfile::tempdir().unwrap();
        let root_path = scratch.path();
        let out = root_path.join("out");
        let invalid = OsStr::from_bytes(b"stale-\xff");
        write_file(&out.join(invalid), "stale");
        write_file(&out.join("server").join(invalid), "stale");
        write_file(
            &out.join(OsStr::from_bytes(b"stale-dir-\xfe"))
                .join("nested.js"),
            "stale",
        );
        write_file(&out.join("server/unchanged.js"), "unchanged");

        let root = RcStr::from(root_path.to_str().unwrap());
        let tt = new_turbo_tasks();
        tt.run_once({
            let out = out.clone();
            async move {
                read_strongly_consistent_and_apply_effects(
                    write_outputs_with_clear_effect_operation(root, Vec::new(), false, false),
                    |e| e,
                )
                .await?;
                assert_eq!(
                    list_out(&out),
                    vec![
                        "server/",
                        "server/changed.js",
                        "server/new.js",
                        "server/unchanged.js",
                        "static/",
                        "static/chunks/",
                        "static/chunks/a.js",
                        "static/new-dir/",
                        "static/new-dir/a.js",
                    ]
                );
                anyhow::Ok(())
            }
        })
        .await
        .unwrap();
    }

    /// Conflicting effects fail before anything is applied, including the clear effect.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn conflicting_effects_are_not_applied() {
        let scratch = tempfile::tempdir().unwrap();
        let root_path = scratch.path();
        let out = root_path.join("out");
        write_file(&out.join("stale.js"), "stale");
        let root = RcStr::from(root_path.to_str().unwrap());
        let tt = new_turbo_tasks();
        let result = tt
            .run_once(async move {
                read_strongly_consistent_and_apply_effects(
                    write_outputs_with_clear_effect_operation(root, Vec::new(), true, false),
                    |e| e,
                )
                .await?;
                anyhow::Ok(())
            })
            .await;
        assert!(
            format!("{:#}", result.unwrap_err()).contains("conflicting effects"),
            "expected a conflict error"
        );
        assert_eq!(list_out(&out), vec!["stale.js"]);
    }
}
