#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![feature(btree_cursors)] // needed for the `InvalidatorMap` and watcher, reduces time complexity
#![feature(io_error_more)]
#![feature(min_specialization)]
// if `normalize_lexically` isn't eventually stabilized, we can copy the implementation from the
// stdlib into our source tree
#![feature(normalize_lexically)]
#![feature(trivial_bounds)]
// Junction points are used on Windows. We could use a third-party crate for this if the junction
// API isn't eventually stabilized.
#![cfg_attr(windows, feature(junction_point))]
// `std::os::wasi::fs::symlink_path`, used to create symlinks on wasi, is still unstable.
#![cfg_attr(target_os = "wasi", feature(wasi_ext))]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this
#![allow(clippy::mutable_key_type)]

mod canonicalized_path_cache;
mod cell_rope;
mod completion_with_timestamps;
mod content;
mod created_dirs;
mod disk;
pub mod embed;
mod error;
mod fs_map;
pub mod glob;
mod globset;
pub mod invalidation;
mod invalidator_map;
pub mod json;
mod mutex_map;
mod null_fs;
mod path;
mod path_map;
mod path_stamp;
mod read_glob;
mod retry;
pub mod rope;
pub mod source_context;
pub mod util;
pub(crate) mod virtual_fs;
mod watcher;
#[cfg(windows)]
pub mod windows;

use std::{fmt::Debug, fs::FileType, path::PathBuf};

use anyhow::Result;
use auto_hash_map::AutoMap;
use bincode::{Decode, Encode};
use turbo_rcstr::RcStr;
use turbo_tasks::{NonLocalValue, ResolvedVc, ValueToString, Vc, turbobail, turbofmt};

pub use crate::{
    cell_rope::{CellRope, CellRopeBuilder, CellRopeSegment, ComposedFile, SkippableRope},
    completion_with_timestamps::{
        CompletionWithTimestamps, GlobCompletionWithTimestamps, Mtime, may_have_changed_since,
        system_time_to_nanos,
    },
    content::{
        File, FileContent, FileJsonContent, FileLine, FileLinesContent, FileMeta, LinkContent,
        LinkTarget, Permissions, PersistedFileContent, WriteLinkContent, WriteLinkTargetType,
    },
    disk::{DiskFileSystem, canonicalize_to_rcstr, validate_path_length},
    fs_map::DiskFileSystemMap,
    null_fs::NullFileSystem,
    path::{
        FileSystemPath, FileSystemPathOption, RealPathError, RealPathErrorType,
        RealPathWithLinksResult, rebase,
    },
    path_stamp::MTIME_NODE_MODULES_ENV_VAR,
    read_glob::ReadGlobResult,
    virtual_fs::VirtualFileSystem,
    watcher::{DiskWatcherConfig, DiskWatcherPathMatcher, DiskWatcherRecursiveMode},
};
pub(crate) use crate::{
    content::FileComparison,
    disk::{DiskFileSystemInner, format_absolute_fs_path},
    error::AnyhowWrapper,
};

#[turbo_tasks::value_trait]
pub trait FileSystem: ValueToString {
    /// Returns the path to the root of the file system.
    #[turbo_tasks::function]
    fn root(self: ResolvedVc<Self>) -> Vc<FileSystemPath> {
        FileSystemPath::new_normalized_unchecked(self, RcStr::default()).cell()
    }
    #[turbo_tasks::function]
    fn read(self: Vc<Self>, fs_path: FileSystemPath) -> Vc<FileContent>;
    /// Reads the target of a symbolic link (or junction point on Windows). See [`LinkContent`].
    #[turbo_tasks::function]
    fn read_link(self: Vc<Self>, fs_path: FileSystemPath) -> Vc<LinkContent>;
    /// Returns whether a symbolic link is a junction point on Windows. Always `false` on all other
    /// platforms.
    #[turbo_tasks::function]
    fn is_junction_point(self: Vc<Self>, fs_path: FileSystemPath) -> Vc<bool>;
    #[turbo_tasks::function]
    fn raw_read_dir(self: Vc<Self>, fs_path: FileSystemPath) -> Vc<RawDirectoryContent>;
    #[turbo_tasks::function]
    fn write(self: Vc<Self>, fs_path: FileSystemPath, content: Vc<FileContent>) -> Vc<()>;
    /// Writes a file composed from other tasks' cells. See [`FileSystemPath::write_composed`].
    ///
    /// File systems that persist writes can persist only the [`CellRope`] instead of the file's
    /// bytes.
    #[turbo_tasks::function]
    fn write_composed(self: Vc<Self>, fs_path: FileSystemPath, content: Vc<ComposedFile>)
    -> Vc<()>;
    /// Creates a symbolic link. See [`WriteLinkContent`] and [`FileSystemPath::write_link`].
    #[turbo_tasks::function]
    fn write_link(self: Vc<Self>, fs_path: FileSystemPath, target: Vc<WriteLinkContent>) -> Vc<()>;
    #[turbo_tasks::function]
    fn metadata(self: Vc<Self>, fs_path: FileSystemPath) -> Vc<FileMeta>;
    /// Tracks a file consumed by an external reader that reports the file only after reading it
    /// (for example a webpack loader). It depends on the content of the file
    /// ([`FileSystem::read`]), so it invalidates the calling task when the content changes, and
    /// returns the error of [`FileSystem::read`] when the file can't be read.
    ///
    /// The result also reports until when a change of the file might have gone unnoticed, so that
    /// the reader can detect whether the file might have changed between its own read and the
    /// tracking. See [`CompletionWithTimestamps::may_have_changed_since`].
    ///
    /// The default implementation only subscribes to the content: a file system that can't change
    /// behind Turbopack's back can't have a change go unnoticed. [`DiskFileSystem`] overrides it.
    #[turbo_tasks::function]
    async fn track_file_with_timestamps(
        self: Vc<Self>,
        fs_path: FileSystemPath,
    ) -> Result<Vc<CompletionWithTimestamps>> {
        self.read(fs_path).await?;
        Ok(CompletionWithTimestamps {
            unknown_before_timestamp: None,
        }
        .cell())
    }
}

#[derive(Hash, Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub enum RawDirectoryEntry {
    File,
    Directory,
    Symlink,
    // Other just means 'not a file, directory, or symlink'
    Other,
}

#[derive(Hash, Clone, Debug, PartialEq, Eq, NonLocalValue, Encode, Decode)]
pub enum DirectoryEntry {
    File(FileSystemPath),
    Directory(FileSystemPath),
    Symlink(FileSystemPath),
    Other(FileSystemPath),
    Error(RcStr),
}

impl DirectoryEntry {
    /// Handles the `DirectoryEntry::Symlink` variant by checking the symlink target
    /// type and replacing it with `DirectoryEntry::File` or
    /// `DirectoryEntry::Directory`.
    pub async fn resolve_symlink(self) -> Result<Self> {
        if let DirectoryEntry::Symlink(symlink) = &self {
            let result = &*symlink.realpath_with_links().await?;
            let real_path = match &result.path_result {
                Ok(path) => path,
                Err(error) => {
                    return Ok(DirectoryEntry::Error(RcStr::from(error.to_string())));
                }
            };
            Ok(match *real_path.get_type().await? {
                FileSystemEntryType::Directory => DirectoryEntry::Directory(real_path.clone()),
                FileSystemEntryType::File => DirectoryEntry::File(real_path.clone()),
                // Happens if the link is to a non-existent file
                FileSystemEntryType::NotFound => DirectoryEntry::Error(
                    turbofmt!("Symlink {symlink} points at {real_path} which does not exist")
                        .await?,
                ),
                // This is caused by eventual consistency
                FileSystemEntryType::Symlink => turbobail!(
                    "Symlink {symlink} points at a symlink but realpath_with_links returned a path"
                ),
                _ => self,
            })
        } else {
            Ok(self)
        }
    }

    pub fn path(self) -> Option<FileSystemPath> {
        match self {
            DirectoryEntry::File(path)
            | DirectoryEntry::Directory(path)
            | DirectoryEntry::Symlink(path)
            | DirectoryEntry::Other(path) => Some(path),
            DirectoryEntry::Error(_) => None,
        }
    }
}

#[turbo_tasks::value]
#[derive(Hash, Clone, Copy, Debug)]
pub enum FileSystemEntryType {
    NotFound,
    File,
    Directory,
    Symlink,
    /// These would be things like named pipes, sockets, etc.
    Other,
    Error,
}

impl From<FileType> for FileSystemEntryType {
    fn from(file_type: FileType) -> Self {
        match file_type {
            t if t.is_dir() => FileSystemEntryType::Directory,
            t if t.is_file() => FileSystemEntryType::File,
            t if t.is_symlink() => FileSystemEntryType::Symlink,
            _ => FileSystemEntryType::Other,
        }
    }
}

impl From<DirectoryEntry> for FileSystemEntryType {
    fn from(entry: DirectoryEntry) -> Self {
        FileSystemEntryType::from(&entry)
    }
}

impl From<&DirectoryEntry> for FileSystemEntryType {
    fn from(entry: &DirectoryEntry) -> Self {
        match entry {
            DirectoryEntry::File(_) => FileSystemEntryType::File,
            DirectoryEntry::Directory(_) => FileSystemEntryType::Directory,
            DirectoryEntry::Symlink(_) => FileSystemEntryType::Symlink,
            DirectoryEntry::Other(_) => FileSystemEntryType::Other,
            DirectoryEntry::Error(_) => FileSystemEntryType::Error,
        }
    }
}

impl From<RawDirectoryEntry> for FileSystemEntryType {
    fn from(entry: RawDirectoryEntry) -> Self {
        FileSystemEntryType::from(&entry)
    }
}

impl From<&RawDirectoryEntry> for FileSystemEntryType {
    fn from(entry: &RawDirectoryEntry) -> Self {
        match entry {
            RawDirectoryEntry::File => FileSystemEntryType::File,
            RawDirectoryEntry::Directory => FileSystemEntryType::Directory,
            RawDirectoryEntry::Symlink => FileSystemEntryType::Symlink,
            RawDirectoryEntry::Other => FileSystemEntryType::Other,
        }
    }
}

#[turbo_tasks::value]
#[derive(Debug)]
pub enum RawDirectoryContent {
    // The entry keys are the directory relative file names
    // e.g. for `/bar/foo`, it will be `foo`
    Entries(AutoMap<RcStr, RawDirectoryEntry>),
    NotFound,
}

impl RawDirectoryContent {
    pub fn new(entries: AutoMap<RcStr, RawDirectoryEntry>) -> Vc<Self> {
        Self::cell(RawDirectoryContent::Entries(entries))
    }

    pub fn not_found() -> Vc<Self> {
        Self::cell(RawDirectoryContent::NotFound)
    }
}

#[turbo_tasks::value]
#[derive(Debug)]
pub enum DirectoryContent {
    Entries(AutoMap<RcStr, DirectoryEntry>),
    NotFound,
}

impl DirectoryContent {
    pub fn new(entries: AutoMap<RcStr, DirectoryEntry>) -> Vc<Self> {
        Self::cell(DirectoryContent::Entries(entries))
    }

    pub fn not_found() -> Vc<Self> {
        Self::cell(DirectoryContent::NotFound)
    }
}

pub async fn to_sys_path(path: FileSystemPath) -> Result<Option<PathBuf>> {
    if let Some(fs) = ResolvedVc::try_downcast_type::<DiskFileSystem>(path.fs) {
        let sys_path = fs.await?.to_sys_path(&path);
        return Ok(Some(sys_path));
    }

    Ok(None)
}
