use std::{
    fs::{self, File},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

use anyhow::{Result, anyhow};
use turbo_persistence::CacheFileUnreadable;

/// Read-only handle to an immutable cache file using positional `pread` / `seek_read` I/O
/// (zero `unsafe`, `SIGBUS`-free, Windows-safe), with optional delete-on-drop for obsolete
/// generations.
pub(crate) struct FileReader {
    path: PathBuf,
    file_name: String,
    file: File,
    len: u64,
    delete_on_drop: AtomicBool,
}

impl FileReader {
    pub(crate) fn open(path: &Path) -> Result<Self> {
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.display().to_string());
        let file = File::open(path)
            .map_err(|e| anyhow::Error::new(CacheFileUnreadable::new(&file_name, e.into())))?;
        let len = file
            .metadata()
            .map_err(|e| anyhow::Error::new(CacheFileUnreadable::new(&file_name, e.into())))?
            .len();

        Ok(Self {
            path: path.to_path_buf(),
            file_name,
            file,
            len,
            delete_on_drop: AtomicBool::new(false),
        })
    }

    #[inline]
    pub(crate) fn len(&self) -> u64 {
        self.len
    }

    #[inline]
    pub(crate) fn unreadable(&self, err: anyhow::Error) -> anyhow::Error {
        anyhow::Error::new(CacheFileUnreadable::new(&self.file_name, err))
    }

    pub(crate) fn mark_delete_on_drop(&self) {
        self.delete_on_drop.store(true, Ordering::Release);
    }

    /// Reads `[offset .. offset + len]` via positional `pread` (`read_exact_at` / `seek_read`).
    pub(crate) fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>> {
        let end = offset
            .checked_add(len as u64)
            .ok_or_else(|| self.unreadable(anyhow!("offset overflow at {offset}+{len}")))?;
        if end > self.len {
            return Err(self.unreadable(anyhow!(
                "read out of bounds ({offset}..{end} > {})",
                self.len
            )));
        }
        if len == 0 {
            return Ok(Vec::new());
        }
        let mut buf = vec![0u8; len];
        read_exact_at(&self.file, &mut buf, offset).map_err(|e| self.unreadable(e.into()))?;
        Ok(buf)
    }
}

impl Drop for FileReader {
    fn drop(&mut self) {
        if *self.delete_on_drop.get_mut() {
            let path = std::mem::take(&mut self.path);
            if !path.as_os_str().is_empty() {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

#[cfg(unix)]
fn read_exact_at(file: &File, buf: &mut [u8], offset: u64) -> std::io::Result<()> {
    use std::os::unix::fs::FileExt;
    file.read_exact_at(buf, offset)
}

#[cfg(windows)]
fn read_exact_at(file: &File, mut buf: &mut [u8], mut offset: u64) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    while !buf.is_empty() {
        let n = file.seek_read(buf, offset)?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "failed to fill whole buffer",
            ));
        }
        buf = &mut buf[n..];
        offset += n as u64;
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn read_exact_at(_file: &File, _buf: &mut [u8], _offset: u64) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "positional file reads are unsupported on this target",
    ))
}

#[inline]
pub(crate) fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(buf[off..off + 4].try_into().unwrap())
}

#[inline]
pub(crate) fn read_u64_le(buf: &[u8], off: usize) -> u64 {
    u64::from_le_bytes(buf[off..off + 8].try_into().unwrap())
}

/// Fsyncs a directory so newly created or renamed file entries are durable across power loss.
/// Skipped on Windows (where directory handles cannot be synced) and Miri, matching
/// `turbo-persistence`.
pub(crate) fn sync_dir(_dir: &Path) -> Result<()> {
    #[cfg(not(any(windows, miri)))]
    File::open(_dir).and_then(|d| d.sync_data())?;
    Ok(())
}
