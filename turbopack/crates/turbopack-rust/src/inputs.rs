//! The user sources a build consumed, recorded so an edit can invalidate the build and a stale
//! build can be detected. Source files are never copied or materialized.
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};

use anyhow::{Context, Result, ensure};
use bincode::{Decode, Encode};
use turbo_rcstr::RcStr;
use turbo_tasks::ResolvedVc;
use turbo_tasks_fs::{DiskFileSystem, FileSystemPath, to_sys_path};

use crate::paths::paths_refer_to_same_file;

/// Live metadata fingerprint of a file or directory. Comparing stamps around a cargo run detects
/// inputs changing while cargo read them, even before watcher events arrive. On Unix, ctime and
/// inode also reveal edits that restore the previous mtime or replace the file.
#[turbo_tasks::task_input]
#[derive(Clone, Debug, Default, Hash, PartialEq, Eq, Encode, Decode)]
pub(crate) struct Stamp {
    modified: Option<(u64, u32)>,
    len: u64,
    // Unix ctime seconds, ctime nanoseconds, and inode; unavailable on other platforms.
    changed: Option<(u64, u64, u64)>,
}

impl Stamp {
    /// Whether the path was modified or had its metadata changed after `instant`
    /// (a duration since the Unix epoch).
    fn after(&self, instant: Duration) -> bool {
        let later = |seconds: u64, nanos: u64| Duration::new(seconds, nanos as u32) > instant;
        self.modified
            .is_some_and(|(seconds, nanos)| later(seconds, nanos.into()))
            || self
                .changed
                .is_some_and(|(seconds, nanos, _)| later(seconds, nanos))
    }
}

/// Read uncached OS metadata, recording a missing path as `None`.
fn stamp(path: &Path) -> Result<Option<Stamp>> {
    let meta = match std::fs::metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| format!("reading metadata: {}", path.display()));
        }
    };
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|time| (time.as_secs(), time.subsec_nanos()));
    #[cfg(unix)]
    let changed = {
        use std::os::unix::fs::MetadataExt;
        Some((meta.ctime() as u64, meta.ctime_nsec() as u64, meta.ino()))
    };
    #[cfg(not(unix))]
    let changed = None;
    Ok(Some(Stamp {
        modified,
        len: meta.len(),
        changed,
    }))
}

/// Entry names of a directory, or `None` when it does not exist. Names the filesystem denies are
/// left out, so the view matches what Turbo Tasks FS reports.
async fn names(path: &FileSystemPath, system: &Path) -> Result<Option<BTreeSet<String>>> {
    let entries = match std::fs::read_dir(system) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| format!("reading directory: {}", system.display()));
        }
    };
    let fs = ResolvedVc::try_downcast_type::<DiskFileSystem>(path.fs)
        .context("cargo inputs require a disk filesystem")?
        .await?;
    let mut names = BTreeSet::new();
    for entry in entries {
        let name = entry?
            .file_name()
            .into_string()
            .map_err(|_| anyhow::anyhow!("non-UTF8 path in {}", system.display()))?;
        if !fs.is_path_denied(&path.join(&name)?) {
            names.insert(name);
        }
    }
    Ok(Some(names))
}

async fn sys_path(path: &FileSystemPath) -> Result<PathBuf> {
    to_sys_path(path.clone())
        .await?
        .context("cargo inputs require a disk filesystem")
}

/// What a build observed. Files are compared by stamp, directories by their entry names. A file
/// that a later edit changes, and a sibling that a later edit adds, both make the record stale.
#[turbo_tasks::task_input]
#[derive(Clone, Debug, Default, Hash, PartialEq, Eq, Encode, Decode)]
pub(crate) struct Inputs {
    // String keys give deterministic ordering and deduplicate paths. The filesystem handle
    // carries root containment and is used for all live reads.
    files: BTreeMap<RcStr, (FileSystemPath, Option<Stamp>)>,
    directories: BTreeMap<RcStr, (FileSystemPath, Option<BTreeSet<String>>)>,
}

impl Inputs {
    pub(crate) fn contains_input(&self, path: &Path) -> Result<bool> {
        for input in self.files.keys() {
            if paths_refer_to_same_file(path, Path::new(input.as_str()))? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Validate directly against the OS, including before publication when watcher delivery may
    /// lag. No file contents are read: stamps guard what the build saw.
    pub(crate) async fn is_current(&self) -> Result<bool> {
        for (path, expected) in self.files.values() {
            if &stamp(&sys_path(path).await?)? != expected {
                return Ok(false);
            }
        }
        for (path, expected) in self.directories.values() {
            if &names(path, &sys_path(path).await?).await? != expected {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

/// Registers inputs with Turbo Tasks FS, so the calling task re-runs when one changes, and
/// records what was seen.
pub(crate) struct Tracker {
    fs: ResolvedVc<DiskFileSystem>,
    /// Canonical directory holding the generated crate and cargo's output. Never an input.
    generated: PathBuf,
    /// When cargo started, as a duration since the Unix epoch. Unset before cargo runs.
    started: Option<Duration>,
    pub inputs: Inputs,
    /// Set when an input changed after `started`, so cargo may have read an older version.
    pub changed_during_build: bool,
}

impl Tracker {
    pub(crate) fn new(root: &FileSystemPath, generated: &Path) -> Result<Self> {
        Ok(Self {
            fs: ResolvedVc::try_downcast_type::<DiskFileSystem>(root.fs)
                .context("cargo inputs require a disk filesystem")?,
            generated: std::fs::canonicalize(generated)
                .with_context(|| format!("resolving {}", generated.display()))?,
            started: None,
            inputs: Inputs::default(),
            changed_during_build: false,
        })
    }

    /// Everything tracked from now on was discovered after cargo ran: it must be older than the
    /// run that is about to start.
    pub(crate) fn start(&mut self, started: Duration) {
        self.started = Some(started);
    }

    /// The filesystem path for a source cargo reported, or `None` when it is not a user input:
    /// outside the project root, or part of the generated crate.
    pub(crate) async fn locate(&self, path: &Path) -> Result<Option<FileSystemPath>> {
        let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
        if path.starts_with(&self.generated) {
            return Ok(None);
        }
        Ok(self.fs.await?.try_from_sys_path(self.fs, &path, None))
    }

    /// Track a file and the listing of the directory it is in, so that a new sibling (for
    /// example the file a `mod` declaration resolves to) invalidates too.
    pub(crate) async fn source(&mut self, path: FileSystemPath) -> Result<()> {
        ensure!(
            path.fs == ResolvedVc::upcast(self.fs),
            "cargo inputs must live on the project root's filesystem"
        );
        self.file(path.clone()).await?;
        self.directory(path.parent()).await
    }

    async fn file(&mut self, path: FileSystemPath) -> Result<()> {
        let system = sys_path(&path).await?;
        let key: RcStr = system.to_str().context("non-UTF8 path")?.into();
        if self.inputs.files.contains_key(&key) {
            return Ok(());
        }
        // Register before reading metadata: a change after this point reaches the task.
        self.fs.await?.track_file(&path).await?;
        let stamp = stamp(&system)?;
        self.note_stamp(&stamp);
        self.inputs.files.insert(key, (path, stamp));
        Ok(())
    }

    async fn directory(&mut self, path: FileSystemPath) -> Result<()> {
        let system = sys_path(&path).await?;
        let key: RcStr = system.to_str().context("non-UTF8 path")?.into();
        if self.inputs.directories.contains_key(&key) {
            return Ok(());
        }
        self.fs.await?.track_directory(&path).await?;
        let stamp = stamp(&system)?;
        self.note_stamp(&stamp);
        let names = names(&path, &system).await?;
        self.inputs.directories.insert(key, (path, names));
        Ok(())
    }

    fn note_stamp(&mut self, stamp: &Option<Stamp>) {
        if let (Some(started), Some(stamp)) = (self.started, stamp) {
            self.changed_during_build |= stamp.after(started);
        }
    }
}
