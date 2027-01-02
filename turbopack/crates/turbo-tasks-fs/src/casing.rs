//! Keeps the spelling of written paths exact, see [`Casing`].

use std::{
    ffi::{OsStr, OsString},
    fs::FileType,
    future::Future,
    io::{self, ErrorKind},
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context, Result};
use dashmap::DashMap;
use parking_lot::Mutex;
use rustc_hash::{FxBuildHasher, FxHashMap};
use smallvec::SmallVec;
use tokio::sync::{OnceCell, RwLock, RwLockReadGuard};
use turbo_tasks::ApplyError;

use crate::{
    disk::{ConcurrencyLimitedExt, DiskFileSystemInner, remove_symbolic_link_dir_helper},
    error::AnyhowWrapper,
    retry::retry_blocking,
};

/// A case-insensitive key for a path: its lowercase components, separated by `/`.
///
/// This is a lowercase comparison: it doesn't cover every equivalence a file system might apply
/// (e.g. Unicode normalization).
pub(crate) fn fold_case(path: &Path) -> String {
    let mut folded = String::new();
    for component in path.components() {
        if !folded.is_empty() {
            folded.push('/');
        }
        folded.push_str(&fold_name(component.as_os_str()));
    }
    folded
}

fn fold_name(name: &OsStr) -> String {
    name.to_string_lossy().to_lowercase()
}

/// The kind of a directory entry, without following links.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum EntryKind {
    Dir,
    /// A symlink, or on Windows also a junction point.
    Link,
    /// A file or another kind of entry.
    Other,
}

impl EntryKind {
    fn of(file_type: FileType) -> Self {
        // Checked first: on Windows, junction points are reported as directories too.
        if file_type.is_symlink() {
            EntryKind::Link
        } else if file_type.is_dir() {
            EntryKind::Dir
        } else {
            EntryKind::Other
        }
    }
}

/// Keeps the spelling of the paths written by a [`DiskFileSystem`][crate::DiskFileSystem]
/// exact.
///
/// On a case-insensitive file system, writing `foo/page.js` would otherwise reuse an existing
/// `Foo/` directory or `Page.js` file (an *alias* of the requested entry, e.g. left by a previous
/// session), and the output would keep that spelling. So before a write, the written path and its
/// ancestor directories below the root are looked up in listings of their directories, which
/// are cached for the session (every directory that existed before is listed at most once, and
/// the changes made by the file system itself are recorded):
/// - When only the exact names are found (or nothing, then the names are recorded before the write
///   creates them), the write runs as usual.
/// - When an entry with another spelling is found, its directory is listed again, and the identity
///   of both spellings is compared. Only a confirmed alias is corrected: a directory is renamed to
///   the requested spelling (in place, so files written into it are kept), and a file or link is
///   removed, so that the write creates it with the requested spelling. On a case-sensitive file
///   system, an entry with another spelling is a distinct entry, which is left alone.
///
/// Corrections stop at links: entries below a link (to a directory) are neither listed nor
/// renamed.
///
/// Writes run concurrently, holding a shared gate. A write that needs to check or correct an
/// entry with another spelling waits for exclusive access instead, which it holds until it has
/// written the entry and recorded that in the effect state. So no other write runs between the
/// correction and the write, and a write of the previous spelling that was in progress has
/// completed (and its applied state can be forgotten, so that writing the previous spelling again
/// isn't skipped). The clear effect also takes the shared gate while it decides about an entry with
/// another spelling than a written path.
///
/// Entries created by someone else after the directory was listed are not found, until the file
/// system is invalidated (see [`Casing::clear`]).
#[derive(Default)]
pub(crate) struct Casing {
    /// Listings of directories, by the path of the directory.
    listings: DashMap<PathBuf, Arc<DirListing>, FxBuildHasher>,
    /// Ancestor directories that have been checked: `true` for a directory with the requested
    /// spelling (or one that will be created with it), `false` for a link or another kind of
    /// entry, below which nothing is checked.
    checked: DashMap<PathBuf, bool, FxBuildHasher>,
    /// Shared by writes, exclusive for writes that correct an entry, see above.
    gate: RwLock<()>,
    #[cfg(test)]
    pub(crate) test_hooks: test_hooks::TestHooks,
}

type Names = FxHashMap<String, SmallVec<[(OsString, EntryKind); 1]>>;

/// The names in a directory, grouped by their case-folded name. Loaded lazily.
#[derive(Default)]
struct DirListing {
    names: OnceCell<Mutex<Names>>,
}

/// The result of looking up a name in a cached listing.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Slot {
    /// The exact name is known, as an entry of this kind.
    Exact(EntryKind),
    /// No entry with the name is known, even with another spelling. It has been recorded now, as
    /// it is about to be created.
    Reserved,
    /// Only entries with another spelling are known.
    OtherSpelling,
}

impl DirListing {
    fn loaded(names: Names) -> Self {
        Self {
            names: OnceCell::new_with(Some(Mutex::new(names))),
        }
    }

    /// Looks up `name`, and records it with `kind` when no entry with the name is known.
    fn lookup_or_reserve(&self, name: &OsStr, kind: EntryKind) -> Slot {
        let Some(names) = self.names.get() else {
            return Slot::OtherSpelling;
        };
        let mut names = names.lock();
        let entry = names.entry(fold_name(name)).or_default();
        if let Some((_, kind)) = entry.iter().find(|(n, _)| n == name) {
            return Slot::Exact(*kind);
        }
        if entry.is_empty() {
            entry.push((name.to_owned(), kind));
            Slot::Reserved
        } else {
            Slot::OtherSpelling
        }
    }

    /// Records `name` as an entry of `kind`, if the listing is loaded. Returns whether it was
    /// known already.
    fn insert(&self, name: &OsStr, kind: EntryKind) -> bool {
        let Some(names) = self.names.get() else {
            return false;
        };
        let mut names = names.lock();
        let entry = names.entry(fold_name(name)).or_default();
        if let Some((_, known)) = entry.iter_mut().find(|(n, _)| n == name) {
            *known = kind;
            true
        } else {
            entry.push((name.to_owned(), kind));
            false
        }
    }

    fn remove(&self, name: &OsStr) {
        if let Some(names) = self.names.get() {
            let mut names = names.lock();
            let folded = fold_name(name);
            if let Some(entry) = names.get_mut(&folded) {
                entry.retain(|(n, _)| n != name);
                if entry.is_empty() {
                    names.remove(&folded);
                }
            }
        }
    }

    /// Replaces the names that are equal to `folded` case-insensitively with `fresh`. Other names
    /// are left alone, as they might have been changed concurrently.
    fn replace_bucket(&self, folded: String, fresh: SmallVec<[(OsString, EntryKind); 1]>) {
        if let Some(names) = self.names.get() {
            let mut names = names.lock();
            if fresh.is_empty() {
                names.remove(&folded);
            } else {
                names.insert(folded, fresh);
            }
        }
    }

    /// The known names that are equal to `name` case-insensitively, but spelled differently.
    fn other_spellings(&self, name: &OsStr) -> SmallVec<[OsString; 1]> {
        let Some(names) = self.names.get() else {
            return SmallVec::new();
        };
        let names = names.lock();
        names
            .get(&fold_name(name))
            .map(|entry| {
                entry
                    .iter()
                    .filter(|(n, _)| n != name)
                    .map(|(n, _)| n.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    #[cfg(test)]
    fn kind(&self, name: &OsStr) -> Option<EntryKind> {
        let names = self.names.get()?.lock();
        names
            .get(&fold_name(name))?
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, kind)| *kind)
    }
}

fn group_names(entries: Vec<(OsString, EntryKind)>) -> Names {
    let mut names = Names::default();
    for (name, kind) in entries {
        names
            .entry(fold_name(&name))
            .or_default()
            .push((name, kind));
    }
    names
}

/// The identity of a directory entry, without following links.
#[derive(PartialEq, Eq)]
struct EntryId(u64, u64);

#[cfg(unix)]
fn entry_id(path: &Path) -> io::Result<EntryId> {
    use std::os::unix::fs::MetadataExt;
    let metadata = std::fs::symlink_metadata(path)?;
    Ok(EntryId(metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn entry_id(path: &Path) -> io::Result<EntryId> {
    let (volume, index) = crate::windows::file_identity(path)?;
    Ok(EntryId(volume as u64, index))
}

#[cfg(not(any(unix, windows)))]
fn entry_id(_path: &Path) -> io::Result<EntryId> {
    Err(io::Error::new(ErrorKind::Unsupported, "no file identity"))
}

/// Reads the entries of `dir`, without following links. `None` when `dir` doesn't exist.
async fn read_entries(
    inner: &DiskFileSystemInner,
    dir: &Path,
) -> io::Result<Option<Vec<(OsString, EntryKind)>>> {
    let result = retry_blocking(|| {
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            match entry.file_type() {
                Ok(file_type) => entries.push((entry.file_name(), EntryKind::of(file_type))),
                // The entry may have been removed concurrently.
                Err(err) if err.kind() == ErrorKind::NotFound => {}
                Err(err) => return Err(err),
            }
        }
        Ok(entries)
    })
    .concurrency_limited(&inner.read_semaphore)
    .await;
    match result {
        Ok(entries) => Ok(Some(entries)),
        Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            Ok(None)
        }
        Err(err) => Err(err),
    }
}

/// The result of checking the entries with another spelling than a path after a fresh listing of
/// its directory.
pub(crate) struct Confirmed {
    /// The kind of the entry with the exact name, if it exists.
    pub exact: Option<EntryKind>,
    /// The entries with another spelling.
    pub others: Vec<(PathBuf, EntryKind)>,
    /// The entry in `others` that is an alias of the (not listed) entry with the exact name. Only
    /// checked when that doesn't exist.
    pub alias: Option<(PathBuf, EntryKind)>,
}

/// How to apply a write, see [`Casing::plan`].
#[derive(PartialEq, Eq, Debug)]
enum Plan {
    /// The names are exact (or have been reserved): write as usual.
    Write,
    /// An entry with another spelling needs to be checked: write with exclusive access.
    Correct,
}

impl Casing {
    /// Forgets all cached listings, e.g. when the file system is invalidated, as directories might
    /// have been changed by someone else.
    pub fn clear(&self) {
        self.listings.clear();
        self.checked.clear();
    }

    /// Takes the gate in shared mode, see [`Casing`].
    pub async fn shared(&self) -> RwLockReadGuard<'_, ()> {
        self.gate.read().await
    }

    /// Applies a write of an entry of kind `kind` at `full_path` with `apply` (which writes the
    /// entry and records that in the effect state), making sure that the entry gets the spelling of
    /// `full_path`. When `check` returns false (e.g. for removals, or when the effect state shows
    /// that the write is skipped) the spelling isn't checked. `check` is called while holding the
    /// gate, so that a correction that changes the effect state in the meantime is seen.
    pub async fn apply_write<C, F, Fut>(
        &self,
        inner: &DiskFileSystemInner,
        full_path: &Path,
        kind: EntryKind,
        check: C,
        apply: F,
    ) -> Result<(), ApplyError>
    where
        C: Fn() -> bool,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<(), ApplyError>>,
    {
        #[cfg(test)]
        self.test_hooks.pause_at_gate(full_path).await;
        let shared = self.gate.read().await;
        if !check() {
            return apply().await;
        }
        match self.plan(inner, full_path, kind).await.map_err(failed)? {
            Plan::Write => {
                #[cfg(test)]
                self.test_hooks.pause_at_planned(full_path).await;
                apply().await
            }
            Plan::Correct => {
                // Don't wait for exclusive access while holding shared access.
                drop(shared);
                #[cfg(test)]
                self.test_hooks.count_exclusive_waiter();
                let _exclusive = self.gate.write().await;
                // Another correction might have changed the effect state in the meantime.
                if check() {
                    self.correct(inner, full_path, kind).await.map_err(failed)?;
                }
                apply().await
            }
        }
    }

    fn listing(&self, dir: &Path) -> Arc<DirListing> {
        if let Some(listing) = self.listings.get(dir) {
            return listing.clone();
        }
        self.listings.entry(dir.to_owned()).or_default().clone()
    }

    /// The cached listing of `dir`, loading it if needed.
    async fn loaded_listing(
        &self,
        inner: &DiskFileSystemInner,
        dir: &Path,
    ) -> Result<Arc<DirListing>> {
        let listing = self.listing(dir);
        listing
            .names
            .get_or_try_init(|| async {
                // A directory created by the file system in this session contains what the file
                // system wrote into it, which is recorded.
                if inner.created_dirs.contains(dir) {
                    return Ok(Mutex::new(Names::default()));
                }
                #[cfg(test)]
                self.test_hooks.count_cached_listing();
                let entries = read_entries(inner, dir).await?.unwrap_or_default();
                Ok::<_, io::Error>(Mutex::new(group_names(entries)))
            })
            .await
            .with_context(|| format!("reading directory {dir:?} failed"))?;
        Ok(listing)
    }

    /// Records that `dir` is about to be created, so it doesn't need to be listed.
    fn reserve_dir(&self, dir: &Path) {
        self.listings
            .entry(dir.to_owned())
            .or_insert_with(|| Arc::new(DirListing::loaded(Names::default())));
        self.checked.insert(dir.to_owned(), true);
    }

    /// Looks up the entry at `path` in the cached listing of its directory, recording it with
    /// `kind` when it isn't known (see [`Slot::Reserved`]).
    async fn slot(
        &self,
        inner: &DiskFileSystemInner,
        path: &Path,
        kind: EntryKind,
    ) -> Result<Slot> {
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            return Ok(Slot::Exact(EntryKind::Other));
        };
        let slot = self
            .loaded_listing(inner, parent)
            .await?
            .lookup_or_reserve(name, kind);
        if slot == Slot::Reserved && kind == EntryKind::Dir {
            self.reserve_dir(path);
        }
        Ok(slot)
    }

    /// The ancestor directories of `full_path` below the root that haven't been checked yet,
    /// top-down. `None` when an ancestor is a link (or another kind of entry), below which nothing
    /// is checked.
    fn unchecked_ancestors<'p>(
        &self,
        root: &Path,
        full_path: &'p Path,
    ) -> Option<SmallVec<[&'p Path; 8]>> {
        let mut unchecked = SmallVec::<[&Path; 8]>::new();
        let mut current = full_path.parent();
        while let Some(dir) = current {
            if dir == root || !dir.starts_with(root) {
                break;
            }
            match self.checked.get(dir).map(|checked| *checked) {
                Some(true) => break,
                Some(false) => return None,
                None => unchecked.push(dir),
            }
            current = dir.parent();
        }
        unchecked.reverse();
        Some(unchecked)
    }

    /// Checks the names of `full_path` and its ancestors below the root in the cached listings.
    /// Missing names are recorded, as the write creates them.
    async fn plan(
        &self,
        inner: &DiskFileSystemInner,
        full_path: &Path,
        kind: EntryKind,
    ) -> Result<Plan> {
        let root = inner.root_path();
        if full_path == root || !full_path.starts_with(root) {
            return Ok(Plan::Write);
        }
        let Some(unchecked) = self.unchecked_ancestors(root, full_path) else {
            return Ok(Plan::Write);
        };
        for dir in unchecked {
            match self.slot(inner, dir, EntryKind::Dir).await? {
                Slot::Exact(EntryKind::Dir) => {
                    self.checked.insert(dir.to_owned(), true);
                }
                Slot::Reserved => {}
                Slot::Exact(_) => {
                    self.checked.insert(dir.to_owned(), false);
                    return Ok(Plan::Write);
                }
                Slot::OtherSpelling => return Ok(Plan::Correct),
            }
        }
        Ok(match self.slot(inner, full_path, kind).await? {
            Slot::OtherSpelling => Plan::Correct,
            Slot::Exact(_) | Slot::Reserved => Plan::Write,
        })
    }

    /// Like [`Casing::plan`], but confirms entries with another spelling with a fresh listing and
    /// corrects aliases. Called with exclusive access.
    async fn correct(
        &self,
        inner: &DiskFileSystemInner,
        full_path: &Path,
        kind: EntryKind,
    ) -> Result<()> {
        let root = inner.root_path();
        if full_path == root || !full_path.starts_with(root) {
            return Ok(());
        }
        let Some(unchecked) = self.unchecked_ancestors(root, full_path) else {
            return Ok(());
        };
        for dir in unchecked {
            let slot = match self.slot(inner, dir, EntryKind::Dir).await? {
                Slot::OtherSpelling => self.resolve(inner, dir, EntryKind::Dir).await?,
                slot => slot,
            };
            match slot {
                Slot::Exact(EntryKind::Dir) => {
                    self.checked.insert(dir.to_owned(), true);
                }
                Slot::Reserved => {}
                // A link or another kind of entry (which the write replaces): nothing below is
                // checked.
                Slot::Exact(_) | Slot::OtherSpelling => {
                    self.checked.insert(dir.to_owned(), false);
                    return Ok(());
                }
            }
        }
        if self.slot(inner, full_path, kind).await? == Slot::OtherSpelling {
            self.resolve(inner, full_path, kind).await?;
        }
        Ok(())
    }

    /// Resolves an entry with another spelling than `path` (an entry of kind `kind` is written
    /// there): checks it with a fresh listing, and corrects it if it is an alias. Returns the
    /// resulting slot of `path`: `Exact(Dir)` or `Reserved` when the write can continue below it,
    /// `OtherSpelling` when an alias of another kind is left in place.
    async fn resolve(
        &self,
        inner: &DiskFileSystemInner,
        path: &Path,
        kind: EntryKind,
    ) -> Result<Slot> {
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            return Ok(Slot::OtherSpelling);
        };
        // Corrections never act through a link: check the directories from the root down to the
        // entry without following links, rather than relying on what is cached, before listing
        // the directory.
        if !is_real_dir_below(inner.root_path(), parent) {
            return Ok(Slot::OtherSpelling);
        }
        let listing = self.loaded_listing(inner, parent).await?;
        let confirmed = self
            .confirm(inner, path, Some(&listing))
            .await
            .with_context(|| format!("reading directory {parent:?} failed"))?;
        if let Some(exact) = confirmed.exact {
            return Ok(Slot::Exact(exact));
        }
        let Some((alias, alias_kind)) = confirmed.alias else {
            // Only distinct entries with another spelling, if any: the write creates the entry.
            listing.insert(name, kind);
            if kind == EntryKind::Dir {
                self.reserve_dir(path);
            }
            return Ok(Slot::Reserved);
        };
        let alias_name = alias.file_name().unwrap_or_default();
        match (kind, alias_kind) {
            (EntryKind::Dir, EntryKind::Dir) => {
                retry_blocking(|| std::fs::rename(&alias, path))
                    .concurrency_limited(&inner.write_semaphore)
                    .await
                    .with_context(|| {
                        format!("renaming {alias:?} to {path:?} to correct its spelling failed")
                    })?;
                listing.remove(alias_name);
                listing.insert(name, EntryKind::Dir);
                self.forget_below(inner, &alias, true);
                Ok(Slot::Exact(EntryKind::Dir))
            }
            // A link or another kind of entry where a directory is written: it isn't followed or
            // renamed.
            (EntryKind::Dir, _) => Ok(Slot::OtherSpelling),
            // A directory where a file or link is written: the write replaces it.
            (_, EntryKind::Dir) => Ok(Slot::OtherSpelling),
            (_, alias_kind) => {
                retry_blocking(|| {
                    if alias_kind == EntryKind::Link {
                        remove_symbolic_link_dir_helper(&alias)
                    } else {
                        std::fs::remove_file(&alias).or_else(|err| {
                            if err.kind() == ErrorKind::NotFound {
                                Ok(())
                            } else {
                                Err(err)
                            }
                        })
                    }
                })
                .concurrency_limited(&inner.write_semaphore)
                .await
                .with_context(|| {
                    format!("removing {alias:?} to write {path:?} with its spelling failed")
                })?;
                listing.remove(alias_name);
                listing.insert(name, kind);
                self.forget_below(inner, &alias, true);
                Ok(Slot::Reserved)
            }
        }
    }

    /// Checks entries with another spelling than `path`, with a fresh listing of its directory.
    /// With `listing` (for a write holding exclusive access), updates the names in it that are
    /// equal to the name of `path` case-insensitively.
    async fn confirm(
        &self,
        inner: &DiskFileSystemInner,
        path: &Path,
        listing: Option<&DirListing>,
    ) -> io::Result<Confirmed> {
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            return Ok(Confirmed {
                exact: None,
                others: Vec::new(),
                alias: None,
            });
        };
        #[cfg(test)]
        self.test_hooks.count_fresh_listing();
        let entries = read_entries(inner, parent).await?.unwrap_or_default();
        #[cfg(test)]
        self.test_hooks.pause_at_confirm(parent).await;
        let folded = fold_name(name);
        let mut exact = None;
        let mut others = Vec::new();
        let mut bucket = SmallVec::new();
        for (n, kind) in entries {
            if n == name {
                exact = Some(kind);
            } else if fold_name(&n) == folded {
                others.push((parent.join(&n), kind));
            } else {
                continue;
            }
            bucket.push((n, kind));
        }
        if let Some(listing) = listing {
            listing.replace_bucket(folded, bucket);
        }
        let alias = if exact.is_some() {
            None
        } else {
            others
                .iter()
                .find(|(other, _)| self.is_alias(path, other))
                .cloned()
        };
        Ok(Confirmed {
            exact,
            others,
            alias,
        })
    }

    /// Checks entries with another spelling than `path` for the clear effect, which already
    /// listed the directory. See [`Casing::confirm`]. This doesn't change the cached listings:
    /// writes holding the gate in shared mode, like the clear effect, might be recording names in
    /// them. Callers hold the gate in shared mode.
    pub(crate) async fn confirm_for_clear(
        &self,
        inner: &DiskFileSystemInner,
        path: &Path,
    ) -> io::Result<Confirmed> {
        self.confirm(inner, path, None).await
    }

    /// Whether `other` (listed in the same directory as `path`, which isn't listed) is the same
    /// directory entry as `path`. A hard link would be listed with its own name, so it's never an
    /// alias.
    pub(crate) fn is_alias(&self, path: &Path, other: &Path) -> bool {
        #[cfg(test)]
        if self.test_hooks.simulates_aliases() {
            return true;
        }
        match (entry_id(path), entry_id(other)) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        }
    }

    /// Records that the file system wrote an entry of kind `kind` at `path`, which might have
    /// created it and its ancestors below the root.
    pub fn record_written(&self, inner: &DiskFileSystemInner, path: &Path, kind: EntryKind) {
        let root = inner.root_path();
        let mut current = path;
        let mut kind = kind;
        while let Some(parent) = current.parent() {
            if !parent.starts_with(root) {
                break;
            }
            let Some(name) = current.file_name() else {
                break;
            };
            let listing = if inner.created_dirs.contains(parent) {
                // A directory created by the file system in this session isn't listed, so start
                // recording what is written into it.
                Some(
                    self.listings
                        .entry(parent.to_owned())
                        .or_insert_with(|| Arc::new(DirListing::loaded(Names::default())))
                        .clone(),
                )
            } else {
                // When not listed yet, the listing includes the entry when it's needed.
                self.listings.get(parent).map(|listing| listing.clone())
            };
            // When the entry was known already, so are its ancestors.
            let known = listing.is_some_and(|listing| listing.insert(name, kind));
            if known || parent == root {
                break;
            }
            current = parent;
            kind = EntryKind::Dir;
        }
    }

    /// Records that the entry at `path` was removed, e.g. by the clear effect. With `is_dir`,
    /// everything known about the entries below it is forgotten as well.
    pub fn record_removed(&self, inner: &DiskFileSystemInner, path: &Path, is_dir: bool) {
        if let (Some(parent), Some(name)) = (path.parent(), path.file_name())
            && let Some(listing) = self.listings.get(parent)
        {
            listing.remove(name);
        }
        if is_dir {
            self.forget_below(inner, path, false);
        }
    }

    /// Records that a write removed the entry at `path` (of any kind) because it was in the way
    /// of the write, e.g. a directory replaced by a link. Everything known about it and the
    /// entries below it is forgotten, including the applied effects writing there, as those
    /// entries were removed. On a case-insensitive file system, the removed entry might have had
    /// another spelling, see [`Casing::forget_vanished_spellings`].
    pub fn record_replaced(&self, inner: &DiskFileSystemInner, path: &Path) {
        if let (Some(parent), Some(name)) = (path.parent(), path.file_name())
            && let Some(listing) = self.listings.get(parent)
        {
            listing.remove(name);
        }
        self.forget_below(inner, path, true);
        self.forget_vanished_spellings(inner, path);
    }

    /// Records that a removal effect removed the file at `path` by its name. On a case-insensitive
    /// file system, that might have removed an entry with another spelling, see
    /// [`Casing::forget_vanished_spellings`].
    pub fn record_removed_by_name(&self, inner: &DiskFileSystemInner, path: &Path) {
        if let (Some(parent), Some(name)) = (path.parent(), path.file_name())
            && let Some(listing) = self.listings.get(parent)
        {
            listing.remove(name);
        }
        self.forget_vanished_spellings(inner, path);
    }

    /// After the entry at `path` was removed by its name: on a case-insensitive file system, an
    /// entry with another spelling of `path` or of one of its ancestors (an alias) might have been
    /// removed. The applied effects writing paths with such a spelling, which don't exist anymore,
    /// are forgotten (also when they are being applied right now), so that writing them again
    /// isn't skipped, and so are their names in the cached listings. Entries with another spelling
    /// that still exist (distinct entries on a case-sensitive file system) are left alone.
    ///
    /// Only done when another spelling of a component of `path` is known, so it doesn't cost
    /// anything otherwise.
    fn forget_vanished_spellings(&self, inner: &DiskFileSystemInner, path: &Path) {
        if !self.knows_other_spellings(inner, path) {
            return;
        }
        let folded = path
            .components()
            .map(|component| fold_name(component.as_os_str()))
            .collect::<Vec<_>>();
        // The spelling of `path` in `key` (its leading components), if it's another spelling.
        let other_spelling = |key: &[u8]| -> Option<PathBuf> {
            let key = Path::new(std::str::from_utf8(key).ok()?);
            let mut components = key.components();
            let mut spelling = PathBuf::new();
            for folded in &folded {
                let component = components.next()?;
                if fold_name(component.as_os_str()) != *folded {
                    return None;
                }
                spelling.push(component);
            }
            (spelling != path).then_some(spelling)
        };
        // Pure predicate: no file system access while the effect state is locked.
        let keys = inner
            .effect_state_storage
            .keys_matching(|key| other_spelling(key).is_some());
        let mut vanished = FxHashMap::<PathBuf, bool>::default();
        for key in &keys {
            if let Some(spelling) = other_spelling(key) {
                vanished.entry(spelling).or_insert_with_key(|spelling| {
                    matches!(
                        std::fs::symlink_metadata(spelling),
                        Err(err) if err.kind() == ErrorKind::NotFound
                    )
                });
            }
        }
        vanished.retain(|_, vanished| *vanished);
        if vanished.is_empty() {
            return;
        }
        inner.effect_state_storage.invalidate_applied(|key| {
            other_spelling(key).is_some_and(|spelling| vanished.contains_key(&spelling))
        });
        for spelling in vanished.keys() {
            if let (Some(parent), Some(name)) = (spelling.parent(), spelling.file_name())
                && let Some(listing) = self.listings.get(parent)
            {
                listing.remove(name);
            }
            self.forget_below(inner, spelling, false);
            inner.created_dirs.remove_below(spelling);
        }
    }

    /// Whether the cached listings know another spelling of `path` or of one of its ancestors
    /// below the root.
    fn knows_other_spellings(&self, inner: &DiskFileSystemInner, path: &Path) -> bool {
        let root = inner.root_path();
        let mut current = path;
        while let (Some(parent), Some(name)) = (current.parent(), current.file_name()) {
            if !parent.starts_with(root) {
                break;
            }
            if let Some(listing) = self.listings.get(parent)
                && !listing.other_spellings(name).is_empty()
            {
                return true;
            }
            if parent == root {
                break;
            }
            current = parent;
        }
        false
    }

    /// Forgets everything known about `path` and the entries below it, which were removed or
    /// renamed: cached listings and checked directories. With `effects` (for corrections), also
    /// the directories created in this session and the applied effects writing there, so that
    /// writing them again isn't skipped. (Without, e.g. for entries removed by the clear effect,
    /// directories created in this session may stay recorded, which only affects a hint, see
    /// [`CreatedDirs`][crate::created_dirs::CreatedDirs].)
    fn forget_below(&self, inner: &DiskFileSystemInner, path: &Path, effects: bool) {
        // Something is known below `path` only if `path` itself has been checked (or listed):
        // avoid scanning the maps otherwise, e.g. for the many entries the clear effect removes.
        if self.checked.contains_key(path) || self.listings.contains_key(path) {
            self.listings.retain(|dir, _| !dir.starts_with(path));
            self.checked.retain(|dir, _| !dir.starts_with(path));
        }
        if effects {
            inner.created_dirs.remove_below(path);
            let prefix = path.as_os_str().as_encoded_bytes();
            inner.effect_state_storage.invalidate_applied(|key| {
                key.starts_with(prefix)
                    && (key.len() == prefix.len()
                        || std::path::is_separator(key[prefix.len()] as char))
            });
        }
    }

    /// The kind of the entry at `path` in the cached listing of its directory.
    #[cfg(test)]
    pub(crate) fn cached_kind(&self, path: &Path) -> Option<EntryKind> {
        self.listings.get(path.parent()?)?.kind(path.file_name()?)
    }

    /// Loads the cached listing of `dir`.
    #[cfg(test)]
    pub(crate) async fn load_listing(&self, inner: &DiskFileSystemInner, dir: &Path) -> Result<()> {
        self.loaded_listing(inner, dir).await.map(|_| ())
    }

    /// Like the confirmation of a correcting write, which updates the cached listing.
    #[cfg(test)]
    pub(crate) async fn confirm_for_write(
        &self,
        inner: &DiskFileSystemInner,
        path: &Path,
    ) -> Result<()> {
        let listing = self.loaded_listing(inner, path.parent().unwrap()).await?;
        self.confirm(inner, path, Some(&listing)).await?;
        Ok(())
    }
}

fn failed(err: anyhow::Error) -> ApplyError {
    ApplyError::Failed(Arc::new(AnyhowWrapper::from(err)))
}

/// Whether `dir` and its ancestors below `root` are directories (not links or other entries),
/// checked without following links, from the root down.
fn is_real_dir_below(root: &Path, dir: &Path) -> bool {
    if !dir.starts_with(root) {
        return false;
    }
    let mut ancestors: SmallVec<[&Path; 8]> = dir
        .ancestors()
        .take_while(|ancestor| *ancestor != root)
        .collect();
    ancestors.reverse();
    ancestors.into_iter().all(|ancestor| {
        std::fs::symlink_metadata(ancestor)
            .is_ok_and(|metadata| EntryKind::of(metadata.file_type()) == EntryKind::Dir)
    })
}

#[cfg(test)]
pub(crate) mod test_hooks {
    use std::{
        path::{Path, PathBuf},
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
    };

    use parking_lot::Mutex;
    use tokio::sync::Notify;

    /// Pauses at a point until released: notifies `reached`, then waits for `release`.
    #[derive(Clone)]
    pub(crate) struct Pause {
        pub path: PathBuf,
        pub reached: Arc<Notify>,
        pub release: Arc<Notify>,
    }

    impl Pause {
        pub fn new(path: PathBuf) -> Self {
            Self {
                path,
                reached: Arc::new(Notify::new()),
                release: Arc::new(Notify::new()),
            }
        }

        /// Waits until the pause is reached, failing the test after a timeout instead of hanging.
        pub async fn wait_reached(&self) {
            tokio::time::timeout(std::time::Duration::from_secs(30), self.reached.notified())
                .await
                .unwrap_or_else(|_| panic!("the pause at {:?} wasn't reached", self.path));
        }
    }

    /// Hooks for tests: counters, pauses, and simulating a case-insensitive file system (entries
    /// are considered aliases whenever they only differ in case).
    #[derive(Default)]
    pub(crate) struct TestHooks {
        pub cached_listings: AtomicUsize,
        pub fresh_listings: AtomicUsize,
        pub exclusive_waiters: AtomicUsize,
        pub simulate_aliases: AtomicBool,
        /// Pauses a write of the path, before it writes (one time).
        pub pause_write: Mutex<Option<Pause>>,
        /// Pauses a write of the path, before it takes the gate (one time).
        pub pause_gate: Mutex<Option<Pause>>,
        /// Pauses a write of the path after checking its spelling without finding another one,
        /// before it writes (one time).
        pub pause_planned: Mutex<Option<Pause>>,
        /// Pauses a removal of the path, after it removed the entry (one time).
        pub pause_removed: Mutex<Option<Pause>>,
        /// Pauses a fresh listing of the directory, after reading it (one time).
        pub pause_confirm: Mutex<Option<Pause>>,
    }

    async fn pause_at(hook: &Mutex<Option<Pause>>, path: &Path) {
        let pause = {
            let mut hook = hook.lock();
            if hook.as_ref().is_some_and(|pause| pause.path == path) {
                hook.take()
            } else {
                None
            }
        };
        if let Some(pause) = pause {
            pause.reached.notify_one();
            pause.release.notified().await;
        }
    }

    impl TestHooks {
        pub fn count_cached_listing(&self) {
            self.cached_listings.fetch_add(1, Ordering::SeqCst);
        }

        pub fn count_fresh_listing(&self) {
            self.fresh_listings.fetch_add(1, Ordering::SeqCst);
        }

        pub fn count_exclusive_waiter(&self) {
            self.exclusive_waiters.fetch_add(1, Ordering::SeqCst);
        }

        pub fn simulates_aliases(&self) -> bool {
            self.simulate_aliases.load(Ordering::SeqCst)
        }

        pub async fn pause_at_write(&self, path: &Path) {
            pause_at(&self.pause_write, path).await
        }

        pub async fn pause_at_gate(&self, path: &Path) {
            pause_at(&self.pause_gate, path).await
        }

        pub async fn pause_at_planned(&self, path: &Path) {
            pause_at(&self.pause_planned, path).await
        }

        pub async fn pause_at_removed(&self, path: &Path) {
            pause_at(&self.pause_removed, path).await
        }

        pub async fn pause_at_confirm(&self, dir: &Path) {
            pause_at(&self.pause_confirm, dir).await
        }
    }
}
