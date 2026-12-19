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
use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHashSet};
use smallvec::SmallVec;
use tracing::Instrument;
use turbo_rcstr::RcStr;
use turbo_tasks::{ApplyError, CapturedEffect, CapturedEffects, Effects, NonLocalValue};

use crate::{
    DiskFileSystem, FileSystemPath,
    casing::fold_case,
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
    /// An entry whose name only differs in case from a kept path (or one of its ancestors), e.g.
    /// the directory with the previous spelling after a case-only rename, is treated like that
    /// path when it is the same entry on a case-insensitive file system (an alias, which the write
    /// corrects to the requested spelling, see `crate::casing::Casing`), and removed when it
    /// is a distinct entry. A kept path wins over a traversed one. The comparison lowercases names,
    /// which doesn't cover every equivalence a file system might apply (e.g. Unicode
    /// normalization).
    ///
    /// The paths are only collected when the effect is applied, and are not retained afterwards.
    pub fn with_clear_effect(
        &self,
        effects: &Effects,
        dir: &FileSystemPath,
        keep: Arc<Vec<RcStr>>,
    ) -> Effects {
        effects.with_additional_effect(Box::new(ClearEffect {
            inner: self.inner.clone(),
            dir: Arc::new(self.to_sys_path_raw(dir)),
            keep,
            effects: effects.captured(),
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
            // Writing a removed entry again (e.g. later in the session) must not be skipped as
            // already applied.
            let removed = state.removed.into_inner();
            if !removed.is_empty() {
                let removed = removed
                    .iter()
                    .map(|path| path.as_os_str().as_encoded_bytes())
                    .collect::<FxHashSet<_>>();
                self.inner
                    .effect_state_storage
                    .invalidate_applied(|key| is_at_or_below_any(key, &removed));
            }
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
        let mut folded_paths: FxHashMap<String, Candidates<'_>> = FxHashMap::default();
        for (&path, &kind) in &paths {
            match folded_paths.entry(fold_case(path)) {
                Entry::Vacant(entry) => {
                    entry.insert(Candidates::One([(kind, path)]));
                }
                Entry::Occupied(mut entry) => entry.get_mut().push((kind, path)),
            }
        }
        ClearState {
            inner: &self.inner,
            dir: &self.dir,
            paths,
            folded_paths,
            removed: Mutex::new(Vec::new()),
            removed_files: AtomicUsize::new(0),
            removed_directories: AtomicUsize::new(0),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PathKind {
    /// The entry is left untouched as a whole.
    Kept,
    /// The entry is the ancestor directory of a kept path, and is traversed.
    Ancestor,
}

/// The paths with the same [`fold_case`] key, kept paths first: when paths that only differ in
/// case are kept and traversed, the entry is kept as a whole, as traversing it could remove the
/// content of the kept path. Usually there is only one, which doesn't need an allocation.
enum Candidates<'a> {
    One([(PathKind, &'a Path); 1]),
    Many(Vec<(PathKind, &'a Path)>),
}

impl<'a> Candidates<'a> {
    fn push(&mut self, candidate: (PathKind, &'a Path)) {
        let mut all = match self {
            Candidates::One([first]) => vec![*first],
            Candidates::Many(all) => std::mem::take(all),
        };
        all.push(candidate);
        all.sort_by_key(|(kind, _)| *kind != PathKind::Kept);
        *self = Candidates::Many(all);
    }

    fn as_slice(&self) -> &[(PathKind, &'a Path)] {
        match self {
            Candidates::One(one) => one,
            Candidates::Many(all) => all,
        }
    }
}

struct ClearState<'a> {
    inner: &'a DiskFileSystemInner,
    /// The cleared directory.
    dir: &'a Path,
    /// The kept paths and their ancestors, relative to `dir`.
    paths: FxHashMap<&'a Path, PathKind>,
    /// `paths` by their [`fold_case`] keys. Used for entries that aren't kept exactly.
    folded_paths: FxHashMap<String, Candidates<'a>>,
    /// The removed entries, whose applied effects are forgotten afterwards.
    removed: Mutex<Vec<PathBuf>>,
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
        let names: Vec<&OsString> = entries.iter().map(|(name, _)| name).collect();
        // Reports the first error.
        join_all(
            entries
                .iter()
                .map(|(name, file_type)| clear_entry(state, dir.join(name), *file_type, &names)),
        )
        .await
        .into_iter()
        .collect()
    }
    .boxed()
}

/// Removes the entry at `path`, unless it is kept, or traverses it if it is an ancestor of a
/// kept path. `siblings` are the names in its directory (including its own).
async fn clear_entry(
    state: &ClearState<'_>,
    path: PathBuf,
    file_type: FileType,
    siblings: &[&OsString],
) -> Result<()> {
    let relative = path
        .strip_prefix(state.dir)
        .with_context(|| format!("{path:?} is not in {:?}", state.dir))?;
    // `file_type` comes from `read_dir`, so it doesn't follow links: links are removed, not their
    // targets.
    let exact = state.paths.get(relative).copied();
    if exact == Some(PathKind::Kept) {
        return Ok(());
    }
    // Paths that only differ in case, as names in the directory of the entry. The directory was
    // reached by traversing real directories (never links), so candidates are only considered in
    // it: a candidate whose directory is spelled differently must be the same directory (an alias
    // on a case-insensitive file system), not a distinct directory or a link to another one. Its
    // name is then used in the directory of the entry, so the candidate is never accessed through
    // another path.
    let parent = relative.parent().unwrap_or(Path::new(""));
    let dir = path.parent().unwrap_or(state.dir);
    let candidates = state
        .folded_paths
        .get(&fold_case(relative))
        .map(Candidates::as_slice)
        .unwrap_or_default()
        .iter()
        .filter(|(_, candidate)| *candidate != relative)
        .filter_map(|&(kind, candidate)| {
            let name = candidate.file_name()?;
            // When both are listed, they are distinct entries (on a case-sensitive file system).
            if siblings.iter().any(|sibling| *sibling == name) {
                return None;
            }
            let candidate_parent = candidate.parent().unwrap_or(Path::new(""));
            if candidate_parent != parent
                && !state
                    .inner
                    .casing
                    .is_alias(&state.dir.join(candidate_parent), dir)
            {
                return None;
            }
            Some((kind, dir.join(name)))
        });
    if exact == Some(PathKind::Ancestor) {
        // A kept path that only differs in case wins, if it is the same entry (on a
        // case-insensitive file system).
        let kept = candidates
            .filter(|(kind, _)| *kind == PathKind::Kept)
            .collect::<SmallVec<[_; 1]>>();
        if !kept.is_empty() {
            let _gate = state.inner.casing.shared().await;
            if kept
                .iter()
                .any(|(_, kept)| state.inner.casing.is_alias(kept, &path))
            {
                return Ok(());
            }
        }
        return traverse(state, path, file_type).await;
    }
    let candidates = candidates.collect::<SmallVec<[_; 1]>>();
    if candidates.is_empty() {
        return remove_entry(state, &path, file_type).await;
    }

    // The path only differs in case from kept paths or ancestors of one in the same directory. It
    // might be an alias of one of them on a case-insensitive file system, which a concurrent
    // write might be correcting right now: decide while holding the gate in shared mode, which a
    // correcting write holds exclusively.
    let gate = state.inner.casing.shared().await;
    for (kind, other) in candidates {
        let confirmed = state
            .inner
            .casing
            .confirm_for_clear(state.inner, &other)
            .await
            .with_context(|| format!("reading directory of {other:?} failed"))?;
        if !confirmed.others.iter().any(|(o, _)| *o == path) {
            drop(gate);
            // It has been corrected (or removed) in the meantime.
            if confirmed.exact.is_some() {
                let file_type = match std::fs::symlink_metadata(&other) {
                    Ok(metadata) => metadata.file_type(),
                    Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
                    Err(err) => {
                        return Err(err).with_context(|| format!("reading {other:?} failed"));
                    }
                };
                return handle_kept(state, other, kind, file_type).await;
            }
            return Ok(());
        }
        if confirmed
            .alias
            .as_ref()
            .is_some_and(|(alias, _)| *alias == path)
        {
            drop(gate);
            // Continue with the requested spelling, so that the paths of the entries in it match
            // the kept paths.
            return handle_kept(state, other, kind, file_type).await;
        }
    }
    // A distinct entry.
    let result = remove_entry(state, &path, file_type).await;
    drop(gate);
    result
}

/// Handles an entry that is (an alias of) a kept path or an ancestor of one.
async fn handle_kept(
    state: &ClearState<'_>,
    path: PathBuf,
    kind: PathKind,
    file_type: FileType,
) -> Result<()> {
    match kind {
        PathKind::Kept => Ok(()),
        PathKind::Ancestor => traverse(state, path, file_type).await,
    }
}

/// Traverses the ancestor directory of a kept path at `path`.
async fn traverse(state: &ClearState<'_>, path: PathBuf, file_type: FileType) -> Result<()> {
    if file_type.is_dir() {
        clear_dir(state, path).await
    } else {
        // A file or a link where a directory is written: the write replaces it.
        Ok(())
    }
}

/// Removes the entry at `path`, a directory as a whole.
async fn remove_entry(state: &ClearState<'_>, path: &Path, file_type: FileType) -> Result<()> {
    if file_type.is_dir() {
        remove_dir_all(state.inner, path).await?;
        state.removed_directories.fetch_add(1, Ordering::Relaxed);
    } else {
        remove(state.inner, path, is_dir_link(path, file_type)).await?;
        state.removed_files.fetch_add(1, Ordering::Relaxed);
    }
    state
        .inner
        .casing
        .record_removed(state.inner, path, file_type.is_dir());
    state.removed.lock().push(path.to_owned());
    Ok(())
}

/// Whether the path `key` (encoded bytes) is one of `paths` or below one of them.
fn is_at_or_below_any(key: &[u8], paths: &FxHashSet<&[u8]>) -> bool {
    paths.contains(key)
        || key
            .iter()
            .enumerate()
            .any(|(i, &byte)| std::path::is_separator(byte as char) && paths.contains(&key[..i]))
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
    use std::{
        fs,
        path::Path,
        sync::{Arc, atomic::Ordering},
    };

    use turbo_rcstr::{RcStr, rcstr};
    use turbo_tasks::{Effects, Vc, read_strongly_consistent_and_apply_effects, take_effects};
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

    use crate::{
        DiskFileSystem, DiskFileSystemMap, DiskWatcherConfig, File, FileContent, FileSystem,
        FileSystemPath, WriteLinkContent, WriteLinkTargetType,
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
        simulate_aliases: bool,
    ) -> anyhow::Result<Vc<Effects>> {
        let fs = test_fs(root.clone()).await?;
        set_simulate_aliases(&fs, simulate_aliases);
        let op = write_outputs_operation(root.clone(), conflicting);
        op.read_strongly_consistent().await?;
        let effects = take_effects(op).await?;
        let out = test_fs(root).root().await?.join("out")?;
        Ok(fs.with_clear_effect(&effects, &out, Arc::new(keep)).cell())
    }

    /// Simulates a case-insensitive file system: entries that only differ in case are considered
    /// aliases of each other.
    fn set_simulate_aliases(fs: &DiskFileSystem, simulate_aliases: bool) {
        fs.inner
            .casing
            .test_hooks
            .simulate_aliases
            .store(simulate_aliases, Ordering::SeqCst);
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

    /// With a case-insensitive file system (simulated), entries whose names only differ in case
    /// from a written or kept path, or one of their ancestors, are aliases of that path: the
    /// writes correct their spelling, and the clear effect handles them like that path.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn matches_case_insensitively() {
        let scratch = tempfile::tempdir().unwrap();
        let root_path = scratch.path();
        let out = root_path.join("out");
        // The previous spelling of the `static/new-dir` directory: renamed by the write
        write_file(&out.join("static/New-Dir/a.js"), "previous");
        // The previous spelling of a written file: replaced by the write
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
                        "server/changed.js",
                        "server/new.js",
                        "server/unchanged.js",
                        "static/",
                        "static/chunks/",
                        "static/chunks/a.js",
                        "static/chunks/retained.js",
                        "static/new-dir/",
                        "static/new-dir/a.js",
                    ]
                );
                assert_eq!(fs::read_to_string(out.join("static/new-dir/a.js"))?, "a");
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

    // Spelling of written paths (see `crate::casing`)

    #[turbo_tasks::function(operation, root)]
    async fn write_files_operation(root: RcStr, files: Vec<(RcStr, RcStr)>) -> anyhow::Result<()> {
        let out = test_fs(root).root().await?.join("out")?;
        for (path, content) in files {
            write(&out, &path, &content)?.await?;
        }
        Ok(())
    }

    #[turbo_tasks::function(operation, root)]
    async fn write_files_effects_operation(
        root: RcStr,
        files: Vec<(RcStr, RcStr)>,
        clear: bool,
        simulate_aliases: bool,
    ) -> anyhow::Result<Vc<Effects>> {
        let fs = test_fs(root.clone()).await?;
        set_simulate_aliases(&fs, simulate_aliases);
        let op = write_files_operation(root.clone(), files);
        op.read_strongly_consistent().await?;
        let effects = take_effects(op).await?;
        if !clear {
            return Ok(effects.cell());
        }
        let out = test_fs(root).root().await?.join("out")?;
        Ok(fs
            .with_clear_effect(&effects, &out, Arc::new(Vec::new()))
            .cell())
    }

    /// Writes `files` (path and content in the output directory) as one batch of effects.
    async fn apply_files(
        root: &RcStr,
        files: &[(&str, &str)],
        clear: bool,
        simulate_aliases: bool,
    ) -> anyhow::Result<()> {
        let files = files
            .iter()
            .map(|(path, content)| (RcStr::from(*path), RcStr::from(*content)))
            .collect();
        read_strongly_consistent_and_apply_effects(
            write_files_effects_operation(root.clone(), files, clear, simulate_aliases),
            |e| e,
        )
        .await?;
        Ok(())
    }

    #[turbo_tasks::function(operation, root)]
    fn test_fs_operation(root: RcStr) -> Vc<DiskFileSystem> {
        test_fs(root)
    }

    /// The number of cached and fresh directory listings so far.
    #[cfg(target_os = "linux")]
    async fn listing_counts(root: &RcStr) -> anyhow::Result<(usize, usize)> {
        let fs = test_fs_operation(root.clone())
            .read_strongly_consistent()
            .await?;
        let hooks = &fs.inner.casing.test_hooks;
        Ok((
            hooks.cached_listings.load(Ordering::SeqCst),
            hooks.fresh_listings.load(Ordering::SeqCst),
        ))
    }

    fn scratch_root(scratch: &tempfile::TempDir) -> (RcStr, std::path::PathBuf) {
        // Canonical, like the roots used outside of tests: on Windows `DiskFileSystem` expects
        // verbatim (`\\?\`) paths, and on macOS the temp dir is behind a link.
        let root = crate::canonicalize_to_rcstr(scratch.path()).unwrap();
        let out = std::path::Path::new(root.as_str()).join("out");
        (root, out)
    }

    /// On a case-sensitive file system, an entry with another spelling is a distinct entry: the
    /// write leaves it alone, and the clear effect removes it.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn distinct_spellings_are_not_corrected() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        write_file(&out.join("Foo/Page.js"), "previous");
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    apply_files(&root, &[("foo/page.js", "new")], false, false).await?;
                    assert_eq!(
                        list_out(&out),
                        vec!["Foo/", "Foo/Page.js", "foo/", "foo/page.js"]
                    );
                    assert_eq!(fs::read_to_string(out.join("Foo/Page.js"))?, "previous");
                    // The clear effect removes the distinct entry, which is listed next to the
                    // written one now.
                    apply_files(&root, &[("foo/page.js", "new")], true, false).await?;
                    assert_eq!(list_out(&out), vec!["foo/", "foo/page.js"]);
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// The clear effect also removes a distinct entry with another spelling before the write
    /// created the requested entry.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn distinct_spelling_is_removed_before_the_write() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        write_file(&out.join("Foo/Page.js"), "previous");
        write_file(&out.join("kept.js"), "kept");
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    let files = vec![
                        (rcstr!("foo/page.js"), rcstr!("new")),
                        (rcstr!("kept.js"), rcstr!("kept")),
                    ];
                    let effects = write_files_effects_operation(root.clone(), files, false, false)
                        .read_strongly_consistent()
                        .await?;
                    let fs = test_fs_operation(root.clone())
                        .read_strongly_consistent()
                        .await?;
                    // Only the clear effect, the writes haven't run.
                    let clear = super::ClearEffect {
                        inner: fs.inner.clone(),
                        dir: Arc::new(out.clone()),
                        keep: Arc::new(Vec::new()),
                        effects: effects.captured(),
                    };
                    turbo_tasks::CapturedEffect::apply(&clear)
                        .await
                        .map_err(|err| anyhow::anyhow!("{err:?}"))?;
                    assert_eq!(list_out(&out), vec!["kept.js"]);
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// Hard links and symlinks with another spelling are listed with their own names, so they are
    /// never mistaken for aliases.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn links_are_not_aliases() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        write_file(&out.join("x/page.js"), "previous");
        fs::hard_link(out.join("x/page.js"), out.join("x/Page.js")).unwrap();
        std::os::unix::fs::symlink("page.js", out.join("x/PAGE.js")).unwrap();
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    apply_files(&root, &[("x/page.js", "new")], false, false).await?;
                    assert_eq!(
                        list_out(&out),
                        vec!["x/", "x/PAGE.js", "x/Page.js", "x/page.js"]
                    );
                    apply_files(&root, &[("x/page.js", "new")], true, false).await?;
                    assert_eq!(list_out(&out), vec!["x/", "x/page.js"]);
                    assert_eq!(fs::read_to_string(out.join("x/page.js"))?, "new");
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// Every directory that existed before is listed at most once, directories created by the
    /// file system aren't listed, and an entry with another spelling is confirmed with a fresh
    /// listing.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn lists_directories_once() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        write_file(&out.join("dir/existing.js"), "existing");
        new_turbo_tasks()
            .run_once(async move {
                apply_files(
                    &root,
                    &[
                        ("dir/a.js", "a"),
                        ("dir/b.js", "b"),
                        ("dir/c.js", "c"),
                        ("new/x.js", "x"),
                        ("new/nested/y.js", "y"),
                    ],
                    false,
                    false,
                )
                .await?;
                // The root, `out` and `out/dir`
                assert_eq!(listing_counts(&root).await?, (3, 0));
                apply_files(
                    &root,
                    &[
                        ("dir/d.js", "d"),
                        ("new/z.js", "z"),
                        ("new/nested/w.js", "w"),
                    ],
                    false,
                    false,
                )
                .await?;
                assert_eq!(listing_counts(&root).await?, (3, 0));
                // Another spelling of `dir`: confirmed with a fresh listing (a distinct entry
                // here).
                apply_files(&root, &[("DIR/e.js", "e")], false, false).await?;
                assert_eq!(listing_counts(&root).await?, (3, 1));
                anyhow::Ok(())
            })
            .await
            .unwrap();
    }

    /// Entries are only corrected after a fresh listing confirmed them, so changes made by someone
    /// else after a directory was listed don't lead to wrong renames.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stale_listings_are_not_acted_on() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        write_file(&out.join("Foo/a.js"), "a");
        write_file(&out.join("Baz/a.js"), "a");
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    // Lists `out`
                    apply_files(&root, &[("x.js", "x")], false, true).await?;
                    // Removed after the listing
                    fs::remove_dir_all(out.join("Foo"))?;
                    // The exact spelling is created after the listing
                    write_file(&out.join("baz/b.js"), "b");
                    apply_files(&root, &[("foo/b.js", "b"), ("baz/c.js", "c")], false, true)
                        .await?;
                    assert_eq!(
                        list_out(&out),
                        vec![
                            "Baz/", "Baz/a.js", "baz/", "baz/b.js", "baz/c.js", "foo/", "foo/b.js",
                            "x.js",
                        ]
                    );
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// A batch writing two spellings of the same path fails before anything is applied.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn conflicting_spellings_in_a_batch_fail() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        write_file(&out.join("stale.js"), "stale");
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    for (files, a, b) in [
                        (
                            [("Foo/a.js", "a"), ("foo/b.js", "b")],
                            "Foo/a.js",
                            "foo/b.js",
                        ),
                        (
                            [("x/Chunk.js", "a"), ("x/chunk.js", "b")],
                            "x/Chunk.js",
                            "x/chunk.js",
                        ),
                        (
                            [("x/Foo", "a"), ("x/foo/bar.js", "b")],
                            "x/Foo",
                            "x/foo/bar.js",
                        ),
                    ] {
                        let error = apply_files(&root, &files, true, false)
                            .await
                            .expect_err("expected the batch to fail");
                        // Debug-formatted native paths: compare the spelled components.
                        let message = format!("{error:#}");
                        for path in [a, b] {
                            for name in path.split('/') {
                                assert!(message.contains(name), "unexpected error: {message}");
                            }
                        }
                        assert!(message.contains("only differ in case"), "{message}");
                        // Nothing written, nothing cleared
                        assert_eq!(list_out(&out), vec!["stale.js"]);
                    }
                    // In separate batches, the spellings don't conflict.
                    apply_files(&root, &[("Foo/a.js", "a")], false, false).await?;
                    apply_files(&root, &[("foo/b.js", "b")], false, false).await?;
                    assert_eq!(fs::read_to_string(out.join("foo/b.js"))?, "b");
                    // Distinct entries on a case-sensitive file system
                    #[cfg(target_os = "linux")]
                    assert_eq!(
                        list_out(&out),
                        vec!["Foo/", "Foo/a.js", "foo/", "foo/b.js", "stale.js"]
                    );
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// With a case-insensitive file system (simulated), the write corrects the spelling of an
    /// alias: a directory is renamed, keeping the files written into it, and a file is replaced,
    /// even when the content is unchanged.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn corrects_spelling_of_aliases() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        write_file(&out.join("Foo/Page.js"), "previous");
        write_file(&out.join("Bar/Same.js"), "same");
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    apply_files(
                        &root,
                        &[
                            ("foo/page.js", "new"),
                            ("foo/other.js", "other"),
                            ("bar/same.js", "same"),
                        ],
                        false,
                        true,
                    )
                    .await?;
                    assert_eq!(
                        list_out(&out),
                        vec!["bar/", "bar/same.js", "foo/", "foo/other.js", "foo/page.js"]
                    );
                    assert_eq!(fs::read_to_string(out.join("foo/page.js"))?, "new");
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// With a case-insensitive file system (simulated), writing a spelling again after it was
    /// corrected to another one writes it again, although the content didn't change.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rewrites_superseded_spellings() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    for (file, dir, expected) in [
                        ("Foo.js", "D/a.js", ["D/", "D/a.js", "Foo.js"]),
                        ("foo.js", "d/a.js", ["d/", "d/a.js", "foo.js"]),
                        ("Foo.js", "D/a.js", ["D/", "D/a.js", "Foo.js"]),
                    ] {
                        apply_files(&root, &[(file, "x"), (dir, "a")], false, true).await?;
                        assert_eq!(list_out(&out), expected);
                    }
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// With a case-insensitive file system (simulated), the clear effect never removes an entry
    /// that a concurrent write corrects.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn clear_coordinates_with_corrections() {
        for _ in 0..20 {
            let scratch = tempfile::tempdir().unwrap();
            let (root, out) = scratch_root(&scratch);
            write_file(&out.join("Foo/Page.js"), "previous");
            write_file(&out.join("Bar.js"), "previous");
            new_turbo_tasks()
                .run_once({
                    let out = out.clone();
                    async move {
                        apply_files(
                            &root,
                            &[("foo/page.js", "new"), ("bar.js", "new")],
                            true,
                            true,
                        )
                        .await?;
                        assert_eq!(fs::read_to_string(out.join("foo/page.js"))?, "new");
                        assert_eq!(fs::read_to_string(out.join("bar.js"))?, "new");
                        assert_eq!(list_out(&out), vec!["bar.js", "foo/", "foo/page.js"]);
                        anyhow::Ok(())
                    }
                })
                .await
                .unwrap();
        }
    }

    /// Casing correction stops at a link, also when the link has the exact spelling: entries in
    /// its target are never renamed or removed.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn correction_stops_at_exact_links() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        let target = scratch.path().join("target");
        write_file(&target.join("Foo/Page.js"), "outside");
        fs::create_dir_all(&out).unwrap();
        std::os::unix::fs::symlink(&target, out.join("link")).unwrap();
        new_turbo_tasks()
            .run_once({
                let target = target.clone();
                async move {
                    // Lists `out` and caches `link` with its exact spelling.
                    apply_files(&root, &[("x.js", "x")], false, true).await?;
                    // The write goes through the link, as before, but nothing is corrected.
                    let _ = apply_files(&root, &[("link/foo/page.js", "new")], false, true).await;
                    assert!(target.join("Foo/Page.js").exists());
                    assert_eq!(fs::read_to_string(target.join("Foo/Page.js"))?, "outside");
                    let mut names: Vec<_> = fs::read_dir(&target)?
                        .map(|e| e.unwrap().file_name().into_string().unwrap())
                        .collect();
                    names.sort();
                    assert!(names.iter().any(|name| name == "Foo"), "{names:?}");
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// With a case-insensitive file system (simulated), a link with another spelling than a written
    /// file is removed (not its target), and the file is written with its spelling.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn link_aliases_are_unlinked() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        let target = scratch.path().join("target.js");
        fs::write(&target, "outside").unwrap();
        fs::create_dir_all(&out).unwrap();
        std::os::unix::fs::symlink(&target, out.join("Page.js")).unwrap();
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                let target = target.clone();
                async move {
                    apply_files(&root, &[("page.js", "new")], false, true).await?;
                    assert_eq!(list_out(&out), vec!["page.js"]);
                    assert!(!fs::symlink_metadata(out.join("page.js"))?.is_symlink());
                    assert_eq!(fs::read_to_string(out.join("page.js"))?, "new");
                    assert_eq!(fs::read_to_string(&target)?, "outside");
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// A fresh listing of a correcting write only updates the names equal to the corrected entry
    /// case-insensitively: names recorded concurrently (e.g. by the write of a sibling) are kept.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn fresh_listings_keep_concurrent_records() {
        use crate::casing::{EntryKind, test_hooks::Pause};

        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        write_file(&out.join("Foo.js"), "previous");
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    let fs = test_fs_operation(root.clone())
                        .read_strongly_consistent()
                        .await?;
                    let inner = fs.inner.clone();
                    inner.casing.load_listing(&inner, &out).await?;
                    let pause = Pause::new(out.clone());
                    *inner.casing.test_hooks.pause_confirm.lock() = Some(pause.clone());
                    let confirm = tokio::spawn({
                        let inner = inner.clone();
                        let path = out.join("foo.js");
                        async move { inner.casing.confirm_for_write(&inner, &path).await }
                    });
                    pause.wait_reached().await;
                    // Recorded after the fresh listing was read
                    inner
                        .casing
                        .record_written(&inner, &out.join("bar.js"), EntryKind::Other);
                    pause.release.notify_one();
                    confirm.await??;
                    assert_eq!(
                        inner.casing.cached_kind(&out.join("bar.js")),
                        Some(EntryKind::Other)
                    );
                    assert_eq!(
                        inner.casing.cached_kind(&out.join("Foo.js")),
                        Some(EntryKind::Other)
                    );
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// With a case-insensitive file system (simulated), a write that corrects an entry waits for
    /// the writes in progress: a write of another spelling (initially missing, so both spellings
    /// would otherwise be written concurrently) completes and records its applied state first,
    /// which the correction then forgets, so that writing that spelling again isn't skipped.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn corrections_wait_for_writes_in_progress() {
        use crate::casing::test_hooks::Pause;

        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        fs::create_dir_all(&out).unwrap();
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    let fs = test_fs_operation(root.clone())
                        .read_strongly_consistent()
                        .await?;
                    let hooks = &fs.inner.casing.test_hooks;
                    // Lists `out`
                    apply_files(&root, &[("x.js", "x")], false, true).await?;
                    std::fs::remove_file(out.join("x.js"))?;
                    let pause = Pause::new(out.join("Foo.js"));
                    *hooks.pause_write.lock() = Some(pause.clone());
                    let waiters = hooks.exclusive_waiters.load(Ordering::SeqCst);
                    let (first, second, ()) = tokio::join!(
                        apply_files(&root, &[("Foo.js", "same")], false, true),
                        async {
                            pause.wait_reached().await;
                            apply_files(&root, &[("foo.js", "same")], false, true).await
                        },
                        async {
                            // Release the first write once the second waits for exclusive
                            // access (or after a timeout, then the assertions below fail).
                            let _ =
                                tokio::time::timeout(std::time::Duration::from_secs(10), async {
                                    while hooks.exclusive_waiters.load(Ordering::SeqCst) == waiters
                                    {
                                        tokio::task::yield_now().await;
                                    }
                                })
                                .await;
                            pause.release.notify_one();
                        }
                    );
                    first?;
                    second?;
                    assert_eq!(list_out(&out), vec!["foo.js"]);
                    // The applied state of `Foo.js` was forgotten.
                    apply_files(&root, &[("Foo.js", "same")], false, true).await?;
                    assert_eq!(list_out(&out), vec!["Foo.js"]);
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    #[turbo_tasks::function(operation, root)]
    async fn write_link_operation(root: RcStr, path: RcStr, target: RcStr) -> anyhow::Result<()> {
        let fs_root = test_fs(root).root().owned().await?;
        fs_root
            .join("out")?
            .join(&path)?
            .write_link(
                WriteLinkContent {
                    target: fs_root.join(&target)?,
                    target_type: WriteLinkTargetType::DirectoryOrJunctionPoint,
                }
                .cell(),
            )
            .await?;
        Ok(())
    }

    #[turbo_tasks::function(operation, root)]
    async fn write_link_effects_operation(
        root: RcStr,
        path: RcStr,
        target: RcStr,
    ) -> anyhow::Result<Vc<Effects>> {
        let op = write_link_operation(root, path, target);
        op.read_strongly_consistent().await?;
        Ok(take_effects(op).await?.cell())
    }

    /// The decision to skip checking the spelling because the effect state shows that the write
    /// is skipped is made under the gate: a correction that changes the effect state while the
    /// write waits for the gate is seen.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn skip_decision_is_made_under_the_gate() {
        use crate::casing::test_hooks::Pause;

        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        fs::create_dir_all(&out).unwrap();
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    let fs = test_fs_operation(root.clone())
                        .read_strongly_consistent()
                        .await?;
                    let hooks = &fs.inner.casing.test_hooks;
                    let files = vec![
                        (rcstr!("Foo.js"), rcstr!("same")),
                        (rcstr!("z.js"), rcstr!("z")),
                    ];
                    // Captured before anything is applied, so the effects have their content.
                    write_files_effects_operation(root.clone(), files.clone(), false, true)
                        .read_strongly_consistent()
                        .await?;
                    apply_files(&root, &[("Foo.js", "same")], false, true).await?;
                    let pause = Pause::new(out.join("Foo.js"));
                    *hooks.pause_gate.lock() = Some(pause.clone());
                    let (first, second) = tokio::join!(
                        read_strongly_consistent_and_apply_effects(
                            write_files_effects_operation(root.clone(), files, false, true),
                            |e| e,
                        ),
                        async {
                            pause.wait_reached().await;
                            let result =
                                apply_files(&root, &[("foo.js", "same")], false, true).await;
                            pause.release.notify_one();
                            result
                        }
                    );
                    first?;
                    second?;
                    assert_eq!(list_out(&out), vec!["Foo.js", "z.js"]);
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// Checking an entry for the clear effect doesn't drop names that a write recorded for the
    /// entries it is about to create.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn clear_classification_keeps_reservations() {
        use crate::casing::{EntryKind, test_hooks::Pause};

        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        fs::create_dir_all(&out).unwrap();
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    let fs = test_fs_operation(root.clone())
                        .read_strongly_consistent()
                        .await?;
                    let inner = fs.inner.clone();
                    inner.casing.load_listing(&inner, &out).await?;
                    // Created after the listing, so it isn't cached
                    write_file(&out.join("Foo.js"), "stale");
                    let pause = Pause::new(out.join("foo.js"));
                    *inner.casing.test_hooks.pause_planned.lock() = Some(pause.clone());
                    let (result, recorded) = tokio::join!(
                        apply_files(&root, &[("foo.js", "new")], true, false),
                        async {
                            pause.wait_reached().await;
                            // The clear removes the distinct entry after checking it.
                            tokio::time::timeout(std::time::Duration::from_secs(30), async {
                                while out.join("Foo.js").exists() {
                                    tokio::time::sleep(std::time::Duration::from_millis(1)).await;
                                }
                            })
                            .await
                            .expect("the clear effect didn't remove Foo.js");
                            let recorded = inner.casing.cached_kind(&out.join("foo.js"));
                            pause.release.notify_one();
                            recorded
                        }
                    );
                    result?;
                    assert_eq!(recorded, Some(EntryKind::Other));
                    assert_eq!(list_out(&out), vec!["foo.js"]);
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// When the file system replaces a directory with a link, what was known about the directory
    /// is forgotten: a later correction doesn't rename entries through the link.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn correction_stops_after_dir_replaced_by_link() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        write_file(&out.join("d/Foo/Page.js"), "previous");
        let target = scratch.path().join("target");
        write_file(&target.join("Foo/Page.js"), "outside");
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                let target = target.clone();
                async move {
                    // Lists `d` (with `Foo`)
                    apply_files(&root, &[("d/x.js", "x")], false, true).await?;
                    read_strongly_consistent_and_apply_effects(
                        write_link_effects_operation(root.clone(), rcstr!("d"), rcstr!("target")),
                        |e| e,
                    )
                    .await?;
                    assert!(fs::symlink_metadata(out.join("d"))?.is_symlink());
                    let _ = apply_files(&root, &[("d/foo/page.js", "new")], false, true).await;
                    assert_eq!(fs::read_to_string(target.join("Foo/Page.js"))?, "outside");
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// A removal by the requested name that removes an entry with another spelling (on a
    /// case-insensitive file system, emulated here) forgets that spelling: writing it again isn't
    /// skipped.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn removal_of_an_alias_forgets_its_spelling() {
        use crate::casing::test_hooks::Pause;

        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        fs::create_dir_all(&out).unwrap();
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    let fs = test_fs_operation(root.clone())
                        .read_strongly_consistent()
                        .await?;
                    let hooks = &fs.inner.casing.test_hooks;
                    apply_files(&root, &[("Foo.js", "same")], false, false).await?;
                    // So that the removal of `foo.js` finds an entry
                    std::fs::hard_link(out.join("Foo.js"), out.join("foo.js"))?;
                    let pause = Pause::new(out.join("foo.js"));
                    *hooks.pause_removed.lock() = Some(pause.clone());
                    let (result, ()) =
                        tokio::join!(apply_files(&root, &[("foo.js", "")], false, false), async {
                            pause.wait_reached().await;
                            // On a case-insensitive file system, `Foo.js` was the same entry.
                            std::fs::remove_file(out.join("Foo.js")).unwrap();
                            pause.release.notify_one();
                        });
                    result?;
                    apply_files(&root, &[("Foo.js", "same")], false, false).await?;
                    assert_eq!(list_out(&out), vec!["Foo.js"]);
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    #[turbo_tasks::function(operation, root)]
    async fn write_files_with_keep_effects_operation(
        root: RcStr,
        files: Vec<(RcStr, RcStr)>,
        keep: Vec<RcStr>,
    ) -> anyhow::Result<Vc<Effects>> {
        let fs = test_fs(root.clone()).await?;
        let op = write_files_operation(root.clone(), files);
        op.read_strongly_consistent().await?;
        let effects = take_effects(op).await?;
        let out = test_fs(root).root().await?.join("out")?;
        Ok(fs.with_clear_effect(&effects, &out, Arc::new(keep)).cell())
    }

    /// An entry whose path only differs in case from a kept path in another directory is checked
    /// against the paths in its own directory only: on a case-sensitive file system, `a/SUB` is
    /// stale although `A/sub` is kept.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn candidates_are_in_the_same_directory() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        write_file(&out.join("A/sub/k"), "kept");
        write_file(&out.join("a/SUB/stale.js"), "stale");
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    read_strongly_consistent_and_apply_effects(
                        write_files_with_keep_effects_operation(
                            root.clone(),
                            vec![(rcstr!("a/x.js"), rcstr!("x"))],
                            vec![rcstr!("A/sub/k")],
                        ),
                        |e| e,
                    )
                    .await?;
                    assert_eq!(
                        list_out(&out),
                        vec!["A/", "A/sub/", "A/sub/k", "a/", "a/x.js"]
                    );
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// The clear effect never traverses a link, also not when a kept path in another directory
    /// only differs in case from an unwritten entry.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn candidates_never_lead_through_links() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        let outside = scratch.path().join("outside");
        write_file(&outside.join("sub/k"), "kept");
        write_file(&outside.join("sub/other.txt"), "outside");
        fs::create_dir_all(&out).unwrap();
        std::os::unix::fs::symlink(&outside, out.join("A")).unwrap();
        write_file(&out.join("a/SUB/stale.js"), "stale");
        new_turbo_tasks()
            .run_once({
                let outside = outside.clone();
                async move {
                    read_strongly_consistent_and_apply_effects(
                        write_files_with_keep_effects_operation(
                            root.clone(),
                            vec![(rcstr!("a/x.js"), rcstr!("x"))],
                            vec![rcstr!("A/sub/k")],
                        ),
                        |e| e,
                    )
                    .await?;
                    assert_eq!(
                        fs::read_to_string(outside.join("sub/other.txt"))?,
                        "outside"
                    );
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// Like `removal_of_an_alias_forgets_its_spelling`, for spellings whose lengths differ: the
    /// lowercase of `K` (KELVIN SIGN, 3 bytes in UTF-8) is `k`.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn removal_of_an_alias_with_another_length_forgets_its_spelling() {
        use crate::casing::test_hooks::Pause;

        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        fs::create_dir_all(&out).unwrap();
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    let fs = test_fs_operation(root.clone())
                        .read_strongly_consistent()
                        .await?;
                    let hooks = &fs.inner.casing.test_hooks;
                    apply_files(&root, &[("\u{212A}.js", "same")], false, false).await?;
                    std::fs::hard_link(out.join("\u{212A}.js"), out.join("k.js"))?;
                    let pause = Pause::new(out.join("k.js"));
                    *hooks.pause_removed.lock() = Some(pause.clone());
                    let (result, ()) =
                        tokio::join!(apply_files(&root, &[("k.js", "")], false, false), async {
                            pause.wait_reached().await;
                            // On a case-insensitive file system, it was the same entry.
                            std::fs::remove_file(out.join("\u{212A}.js")).unwrap();
                            pause.release.notify_one();
                        });
                    result?;
                    apply_files(&root, &[("\u{212A}.js", "same")], false, false).await?;
                    assert_eq!(list_out(&out), vec!["\u{212A}.js"]);
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// Writing an entry that the clear effect removed again (in the same session) isn't skipped as
    /// already applied, for a file and for the content of a removed directory.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rewrites_entries_removed_by_the_clear_effect() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    let files = [("stale.js", "same"), ("d/x.js", "same")];
                    apply_files(&root, &files, false, false).await?;
                    apply_files(&root, &[("keep.js", "keep")], true, false).await?;
                    assert_eq!(list_out(&out), vec!["keep.js"]);
                    apply_files(&root, &files, false, false).await?;
                    assert_eq!(list_out(&out), vec!["d/", "d/x.js", "keep.js", "stale.js"]);
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// An effect that is invalidated while it is being applied (e.g. because a removal by another
    /// spelling removed its file) isn't recorded as applied.
    #[tokio::test]
    async fn invalidated_while_in_progress_is_not_recorded() {
        use turbo_tasks::EffectStateStorage;

        use crate::error::AnyhowWrapper;

        let storage = EffectStateStorage::default();
        let key: Box<[u8]> = b"key".to_vec().into();
        storage
            .run_apply::<AnyhowWrapper, _, _>(
                key.clone(),
                1,
                Some(async || {
                    storage.invalidate_applied(|k| k == b"key");
                    Ok(())
                }),
            )
            .await
            .unwrap();
        assert!(!storage.matches_applied(&key, 1));
        storage
            .run_apply::<AnyhowWrapper, _, _>(key.clone(), 1, Some(async || Ok(())))
            .await
            .unwrap();
        assert!(storage.matches_applied(&key, 1));
    }

    /// Like `removal_of_an_alias_forgets_its_spelling`, for an alias of an ancestor directory: a
    /// removal of `foo/x.js` that removes `Foo/x.js` (emulated here) forgets `Foo/x.js`.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn removal_through_an_alias_directory_forgets_its_spelling() {
        use crate::casing::test_hooks::Pause;

        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        fs::create_dir_all(&out).unwrap();
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    let fs = test_fs_operation(root.clone())
                        .read_strongly_consistent()
                        .await?;
                    let hooks = &fs.inner.casing.test_hooks;
                    apply_files(&root, &[("Foo/x.js", "same")], false, false).await?;
                    // So that the removal of `foo/x.js` finds an entry
                    std::fs::create_dir(out.join("foo"))?;
                    std::fs::hard_link(out.join("Foo/x.js"), out.join("foo/x.js"))?;
                    let pause = Pause::new(out.join("foo/x.js"));
                    *hooks.pause_removed.lock() = Some(pause.clone());
                    let (result, ()) = tokio::join!(
                        apply_files(&root, &[("foo/x.js", "")], false, false),
                        async {
                            pause.wait_reached().await;
                            // On a case-insensitive file system, `Foo/x.js` was the same entry.
                            std::fs::remove_file(out.join("Foo/x.js")).unwrap();
                            pause.release.notify_one();
                        }
                    );
                    result?;
                    apply_files(&root, &[("Foo/x.js", "same")], false, false).await?;
                    assert_eq!(fs::read_to_string(out.join("Foo/x.js"))?, "same");
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }

    /// On a case-insensitive file system, the write corrects the spelling of an alias, also when
    /// it was written with another spelling earlier in the session.
    #[cfg(any(windows, target_os = "macos"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn corrects_spelling_on_case_insensitive_file_systems() {
        let scratch = tempfile::tempdir().unwrap();
        let (root, out) = scratch_root(&scratch);
        write_file(&out.join("Foo/Page.js"), "previous");
        if !out.join("foo/page.js").exists() {
            // Windows CI runs this test: it must not pass without checking anything.
            #[cfg(windows)]
            panic!("expected a case-insensitive file system on Windows");
            // A case-sensitive volume
            #[cfg(not(windows))]
            return;
        }
        new_turbo_tasks()
            .run_once({
                let out = out.clone();
                async move {
                    apply_files(
                        &root,
                        &[("foo/page.js", "new"), ("foo/other.js", "other")],
                        true,
                        false,
                    )
                    .await?;
                    assert_eq!(list_out(&out), vec!["foo/", "foo/other.js", "foo/page.js"]);
                    for (file, expected) in [
                        ("Bar.js", ["Bar.js"]),
                        ("bar.js", ["bar.js"]),
                        ("Bar.js", ["Bar.js"]),
                    ] {
                        apply_files(&root, &[(file, "x")], false, false).await?;
                        let mut names: Vec<String> = fs::read_dir(&out)?
                            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                            .filter(|name| name.ends_with(".js"))
                            .collect();
                        names.sort();
                        assert_eq!(names, expected);
                    }
                    anyhow::Ok(())
                }
            })
            .await
            .unwrap();
    }
}
