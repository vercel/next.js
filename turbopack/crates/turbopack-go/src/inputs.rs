//! Recorded dependency fingerprints and live validation; source files are never materialized.
use std::{collections::BTreeMap, path::Path, time::UNIX_EPOCH};

use anyhow::{Context, Result};
use bincode::{Decode, Encode};
use sha2::{Digest, Sha256};
use turbo_rcstr::RcStr;
use turbo_tasks::ResolvedVc;
use turbo_tasks_fs::{
    DiskFileSystem, FileContent, FileSystemPath, RawDirectoryContent, RawDirectoryEntry,
    to_sys_path,
};

use crate::{
    GoBuildContext, filesystem_with_poll_interval,
    paths::{paths_refer_to_same_file, relative_output_path, validate_source_path},
};

/// Live metadata fingerprint recorded alongside file content hashes and directory inventories.
/// Comparing stamps around discovery and compilation detects inputs changing while Go reads
/// them, even before watcher events arrive. On Unix, ctime and inode also reveal edits that
/// restore the previous mtime or replace the file without changing its contents.
#[turbo_tasks::task_input]
#[derive(Clone, Debug, Default, Hash, PartialEq, Eq, Encode, Decode)]
pub(crate) struct Stamp {
    modified: Option<(u64, u32)>,
    len: u64,
    // Unix ctime seconds, ctime nanoseconds, and inode; unavailable on other platforms.
    changed: Option<(u64, u64, u64)>,
}

impl Stamp {
    /// Equal apart from the ctime.
    fn eq_except_ctime(&self, other: &Stamp) -> bool {
        let inode = |stamp: &Stamp| stamp.changed.map(|(_, _, inode)| inode);
        self.modified == other.modified && self.len == other.len && inode(self) == inode(other)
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

#[turbo_tasks::task_input]
#[derive(Clone, Debug, Hash, PartialEq, Eq, Encode, Decode)]
pub(crate) struct FileInput {
    stamp: Option<Stamp>,
    digest: Option<Vec<u8>>,
}

impl FileInput {
    pub(crate) fn exists(&self) -> bool {
        self.stamp.is_some()
    }

    pub(crate) fn content_digest(&self) -> &Option<Vec<u8>> {
        &self.digest
    }
}

#[turbo_tasks::task_input]
#[derive(Clone, Debug, Hash, PartialEq, Eq, Encode, Decode)]
pub(crate) struct DirectoryInput {
    pub names: Option<BTreeMap<String, u8>>,
    stamp: Option<Stamp>,
}

fn kind(entry: &std::fs::DirEntry) -> Result<u8> {
    let kind = entry.file_type()?;
    Ok(if kind.is_file() {
        0
    } else if kind.is_dir() {
        1
    } else if kind.is_symlink() {
        2
    } else {
        3
    })
}

pub(crate) fn directory(path: &Path) -> Result<DirectoryInput> {
    let names = match std::fs::read_dir(path) {
        Ok(entries) => Some(
            entries
                .map(|entry| {
                    let entry = entry?;
                    Ok((
                        entry
                            .file_name()
                            .into_string()
                            .map_err(|_| anyhow::anyhow!("non-UTF8 Go path"))?,
                        kind(&entry)?,
                    ))
                })
                .collect::<Result<_>>()?,
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => {
            return Err(error).with_context(|| format!("reading directory: {}", path.display()));
        }
    };
    Ok(DirectoryInput {
        names,
        stamp: stamp(path)?,
    })
}

// Compare the same directory view as Tasks FS. Frameworks exclude output
// directories such as .next; their presence must not look like a source race.
async fn input_directory(path: &FileSystemPath, system: &Path) -> Result<DirectoryInput> {
    let mut input = directory(system)?;
    let fs = ResolvedVc::try_downcast_type::<DiskFileSystem>(path.fs)
        .context("Go inputs require a disk filesystem")?;
    let fs = fs.await?;
    if let Some(names) = &mut input.names {
        let mut denied = Vec::new();
        for name in names.keys() {
            if fs.is_path_denied(&path.join(name)?) {
                denied.push(name.clone());
            }
        }
        for name in denied {
            names.remove(&name);
        }
    }
    Ok(input)
}

#[turbo_tasks::task_input]
#[derive(Clone, Debug, Default, Hash, PartialEq, Eq, Encode, Decode)]
pub(crate) struct Inputs {
    // String keys provide deterministic ordering and deduplication of Go-reported paths.
    // Filesystem handles carry root containment and are used for all live reads.
    pub files: BTreeMap<RcStr, (FileSystemPath, FileInput)>,
    pub directories: BTreeMap<RcStr, (FileSystemPath, DirectoryInput)>,
    pub embed_patterns: BTreeMap<RcStr, Vec<RcStr>>,
}

/// Persistent compiler identity. Live filesystem metadata belongs to an individual attempt,
/// so an identical checkout restored with different timestamps or inodes can reuse its output.
#[turbo_tasks::task_input]
#[derive(Clone, Debug, Hash, PartialEq, Eq, Encode, Decode)]
pub(crate) struct CompilerInputs {
    files: BTreeMap<RcStr, (FileSystemPath, Option<Vec<u8>>)>,
    directories: BTreeMap<RcStr, (FileSystemPath, Option<BTreeMap<String, u8>>)>,
}

/// Process-local race guards captured immediately before invoking the compiler.
pub(crate) struct CompilationSnapshot {
    files: BTreeMap<RcStr, (FileSystemPath, Option<Stamp>)>,
    directories: BTreeMap<RcStr, (FileSystemPath, DirectoryInput)>,
}

// FileSystemPath has already selected and bounded the filesystem root. Keep the separate
// symlink check: lexical containment alone cannot prevent a source alias from leaving it.
async fn input_sys_path(path: &FileSystemPath) -> Result<std::path::PathBuf> {
    let system = to_sys_path(path.clone())
        .await?
        .context("Go inputs require a disk filesystem")?;
    // Publication checks also run in top-level tasks. Use the already resolved filesystem
    // handle here, rather than reading a new `root()` task with eventual consistency.
    let root = FileSystemPath::new_normalized_unchecked(path.fs, RcStr::default());
    let root = to_sys_path(root)
        .await?
        .context("Go inputs require a disk filesystem")?;
    validate_source_path(&root, &system)?;
    Ok(system)
}

impl CompilerInputs {
    pub(crate) async fn snapshot(&self) -> Result<Option<CompilationSnapshot>> {
        let mut snapshot = CompilationSnapshot {
            files: BTreeMap::new(),
            directories: BTreeMap::new(),
        };
        for (key, (path, expected)) in &self.directories {
            let path_ref = input_sys_path(path).await?;
            let actual = input_directory(path, &path_ref).await?;
            if &actual.names != expected {
                return Ok(None);
            }
            snapshot
                .directories
                .insert(key.clone(), (path.clone(), actual));
        }
        for (key, (path, expected)) in &self.files {
            let path_ref = input_sys_path(path).await?;
            let before = stamp(&path_ref)?;
            let actual = content_digest(&path_ref)?;
            if before != stamp(&path_ref)? || &actual != expected {
                return Ok(None);
            }
            snapshot.files.insert(key.clone(), (path.clone(), before));
        }
        Ok(snapshot.is_current().await?.then_some(snapshot))
    }
}

impl CompilationSnapshot {
    pub(crate) async fn is_current(&self) -> Result<bool> {
        for (path, expected) in self.files.values() {
            let path = input_sys_path(path).await?;
            if &stamp(&path)? != expected {
                return Ok(false);
            }
        }
        for (path, expected) in self.directories.values() {
            let system = input_sys_path(path).await?;
            if &input_directory(path, &system).await? != expected {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

impl Inputs {
    pub(crate) fn compiler_inputs(&self) -> CompilerInputs {
        CompilerInputs {
            files: self
                .files
                .iter()
                .map(|(key, (path, input))| (key.clone(), (path.clone(), input.digest.clone())))
                .collect(),
            directories: self
                .directories
                .iter()
                .map(|(key, (path, input))| (key.clone(), (path.clone(), input.names.clone())))
                .collect(),
        }
    }
    pub(crate) fn contains_input(&self, path: &Path) -> Result<bool> {
        for input in self.files.keys() {
            if paths_refer_to_same_file(path, Path::new(input.as_str()))? {
                return Ok(true);
            }
        }
        // A new output must not become an embed match on the next build, including when a
        // pattern matches a parent directory whose descendants Go recursively embeds.
        for (root, patterns) in &self.embed_patterns {
            if let Some(relative) = relative_output_path(path, Path::new(root.as_str()))? {
                for pattern in patterns {
                    let pattern = pattern.strip_prefix("all:").unwrap_or(pattern);
                    let matcher = embed_matcher(pattern)?;
                    for ancestor in relative
                        .ancestors()
                        .filter(|path| !path.as_os_str().is_empty())
                    {
                        if matcher.is_match(&ancestor.to_string_lossy().replace('\\', "/")) {
                            return Ok(true);
                        }
                    }
                }
            }
        }
        Ok(false)
    }

    /// Validate directly against the OS, including before publication when watcher delivery may
    /// lag. No file contents are polled: stamps guard the content hashes recorded through Tasks FS.
    pub(crate) async fn is_current(&self) -> Result<bool> {
        for (path, input) in self.files.values() {
            if stamp(&input_sys_path(path).await?)? != input.stamp {
                return Ok(false);
            }
        }
        for (path, input) in self.directories.values() {
            if input_directory(path, &input_sys_path(path).await?)
                .await?
                .names
                != input.names
            {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Like [`Inputs::is_current`], but for a finished build: a file whose only change is its
    /// ctime is compared by contents instead.
    ///
    /// ctime also changes without a content change, e.g. when a hard link to the same inode is
    /// created or removed elsewhere, as package managers do with files linked from a shared
    /// store. While Go runs, ctime is the only way to notice an edit that restores the size and
    /// mtime, so discovery and compilation keep the strict check. A finished compilation
    /// already verified with it that its inputs did not change while Go ran, so afterwards
    /// matching contents mean the output still corresponds to these inputs.
    pub(crate) async fn is_current_after_build(&self) -> Result<bool> {
        for (path, input) in self.files.values() {
            let path = input_sys_path(path).await?;
            let live = stamp(&path)?;
            if live == input.stamp {
                continue;
            }
            let (Some(live), Some(recorded)) = (&live, &input.stamp) else {
                return Ok(false);
            };
            // Re-stamp afterwards to reject a change while hashing.
            if !live.eq_except_ctime(recorded)
                || content_digest(&path)? != input.digest
                || stamp(&path)?.as_ref() != Some(live)
            {
                return Ok(false);
            }
        }
        for (path, input) in self.directories.values() {
            if input_directory(path, &input_sys_path(path).await?)
                .await?
                .names
                != input.names
            {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

pub(crate) struct Tracker<'a> {
    root: &'a FileSystemPath,
    project: &'a Path,
    go_context: &'a GoBuildContext,
    pub inputs: Inputs,
    pub dirty: bool,
}

impl<'a> Tracker<'a> {
    pub(crate) fn new(
        root: &'a FileSystemPath,
        project: &'a Path,
        go_context: &'a GoBuildContext,
    ) -> Self {
        Self {
            root,
            project,
            go_context,
            inputs: Inputs::default(),
            dirty: false,
        }
    }

    pub(crate) async fn path(&self, path: &Path) -> Result<FileSystemPath> {
        let project_fs = ResolvedVc::try_downcast_type::<DiskFileSystem>(self.root.fs)
            .context("Go inputs require a disk filesystem")?;
        if let Some(tracked) = project_fs.await?.try_from_sys_path(project_fs, path, None) {
            validate_source_path(self.project, path)?;
            return Ok(tracked);
        }
        let module_fs = filesystem_with_poll_interval(
            self.go_context.module_cache.clone(),
            self.go_context.poll_interval_ms,
        )
        .resolve()
        .await?;
        let tracked = module_fs
            .await?
            .try_from_sys_path(module_fs, path, None)
            .with_context(|| {
                format!("Go source outside project/module cache: {}", path.display())
            })?;
        validate_source_path(Path::new(self.go_context.module_cache.as_str()), path)?;
        Ok(tracked)
    }

    pub(crate) async fn file(&mut self, path: &Path) -> Result<()> {
        let key: RcStr = path.to_str().context("non-UTF8 Go path")?.into();
        if self.inputs.files.contains_key(&key) {
            return Ok(());
        }
        let tracked = self.path(path).await?;
        let fs = ResolvedVc::try_downcast_type::<DiskFileSystem>(tracked.fs)
            .context("Go inputs require a disk filesystem")?;
        fs.await?.track_file(&tracked).await?;
        let before = stamp(path)?;
        let content = tracked.read().await?;
        let digest = match &*content {
            FileContent::Content(file) => {
                let mut hasher = Sha256::new();
                std::io::copy(&mut file.read(), &mut HashWriter(&mut hasher))?;
                Some(hasher.finalize().to_vec())
            }
            FileContent::NotFound => None,
        };
        let after = stamp(path)?;
        // Verify cached task bytes match the live file. This closes registration races even in
        // one-shot builds, where no filesystem event may have invalidated an old read yet.
        let actual = content_digest(path)?;
        self.dirty |= before != after || after != stamp(path)? || digest != actual;
        self.inputs.files.insert(
            key,
            (
                tracked,
                FileInput {
                    stamp: after,
                    digest,
                },
            ),
        );
        Ok(())
    }

    pub(crate) async fn dir(&mut self, path: &Path) -> Result<()> {
        let key: RcStr = path.to_str().context("non-UTF8 Go path")?.into();
        if self.inputs.directories.contains_key(&key) {
            return Ok(());
        }
        let tracked = self.path(path).await?;
        let fs = ResolvedVc::try_downcast_type::<DiskFileSystem>(tracked.fs)
            .context("Go inputs require a disk filesystem")?;
        fs.await?.track_directory(&tracked).await?;
        let before = input_directory(&tracked, path).await?;
        // DETERMINISM: Recorded and live inventories are compared as BTreeMaps.
        let entries = tracked.raw_read_dir().await?;
        let recorded = match &*entries {
            RawDirectoryContent::NotFound => None,
            RawDirectoryContent::Entries(entries) => Some(
                entries
                    .iter()
                    .map(|(name, entry)| {
                        (
                            name.to_string(),
                            match entry {
                                RawDirectoryEntry::File => 0,
                                RawDirectoryEntry::Directory => 1,
                                RawDirectoryEntry::Symlink => 2,
                                RawDirectoryEntry::Other => 3,
                            },
                        )
                    })
                    .collect(),
            ),
        };
        let after = input_directory(&tracked, path).await?;
        self.dirty |= before != after || recorded != after.names;
        self.inputs.directories.insert(key, (tracked, after));
        Ok(())
    }

    pub(crate) async fn parents(&mut self, path: &Path) -> Result<()> {
        let mut path = path;
        loop {
            self.dir(path).await?;
            if path == self.project || path.exists() {
                break;
            }
            path = path.parent().context("Go lookup has no parent")?;
        }
        Ok(())
    }

    pub(crate) async fn invalidate(&self) -> Result<()> {
        if let Some(fs) = ResolvedVc::try_downcast_type::<DiskFileSystem>(self.root.fs) {
            fs.await?.invalidate();
        }
        filesystem_with_poll_interval(
            self.go_context.module_cache.clone(),
            self.go_context.poll_interval_ms,
        )
        .resolve()
        .strongly_consistent()
        .await?
        .await?
        .invalidate();
        Ok(())
    }
}

fn content_digest(path: &Path) -> Result<Option<Vec<u8>>> {
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| format!("reading Go input: {}", path.display()));
        }
    };
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut HashWriter(&mut hasher))?;
    Ok(Some(hasher.finalize().to_vec()))
}

struct HashWriter<'a>(&'a mut Sha256);
impl std::io::Write for HashWriter<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Translate Go path.Match patterns. In particular, Go treats braces literally, uses ^ for class
/// negation, and gives ** the same meaning as *. Generic filesystem glob dialects differ here.
pub(crate) fn embed_matcher(pattern: &str) -> Result<regex::Regex> {
    let mut expression = String::from(r"\A");
    let mut chars = pattern.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '*' => expression.push_str("[^/]*"),
            '?' => expression.push_str("[^/]"),
            '\\' => {
                let literal = chars.next().context("invalid Go embed escape")?;
                expression.push_str(&regex::escape(&literal.to_string()));
            }
            '[' => {
                expression.push('[');
                if chars.peek() == Some(&'^') {
                    chars.next();
                    expression.push('^');
                }
                loop {
                    match chars.next().context("invalid Go embed character class")? {
                        ']' => {
                            expression.push(']');
                            break;
                        }
                        '\\' => {
                            let literal = chars.next().context("invalid Go embed escape")?;
                            expression.push_str(&regex::escape(&literal.to_string()));
                        }
                        '-' => expression.push('-'),
                        literal => expression.push_str(&regex::escape(&literal.to_string())),
                    }
                }
            }
            literal => expression.push_str(&regex::escape(&literal.to_string())),
        }
    }
    expression.push_str(r"\z");
    Ok(regex::Regex::new(&expression)?)
}

#[cfg(test)]
mod tests {
    use crate::inputs::embed_matcher;
    #[test]
    fn embed_patterns_follow_go_path_match_semantics() {
        for (pattern, name, expected) in [
            ("assets/*", "assets/output", true),
            ("assets/*", "assets/nested/output", false),
            ("assets/**/output", "assets/a/output", true),
            ("assets/**/output", "assets/a/b/output", false),
            ("*.txt", "dist/main", false),
            ("[!ab].txt", "a.txt", true),
            ("[^ab].txt", "a.txt", false),
            ("[^ab].txt", "c.txt", true),
            ("{one,two}", "one", false),
            ("{one,two}", "{one,two}", true),
            (r"[a\-c]", "-", true),
        ] {
            assert_eq!(
                embed_matcher(pattern).unwrap().is_match(name),
                expected,
                "{pattern}: {name}"
            );
        }
    }
}
