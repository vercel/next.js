//! A private, bidirectional IPC channel to a Node.js child process, passed to the child as an
//! inherited file descriptor. The child finds it through the [`IPC_FD_ENV`] environment variable
//! and opens it as a duplex `net.Socket` (see `js/src/child_process/index.ts`).
//!
//! - On Unix this is a `socketpair(2)`. libuv creates `stdio: 'pipe'` handles the same way, so
//!   environments that can run Node.js tooling at all allow it. The child gets it as an extra fd
//!   (not stdin, which is the null device), so processes that the child spawns with inherited stdin
//!   can't read from it.
//! - On Windows this is a duplex named pipe with a unique name, configured like the pipes Rust's
//!   standard library creates for [`Stdio::piped`](std::process::Stdio::piped) (a first and only
//!   instance that rejects remote clients), but readable and writable from both ends. A child
//!   process only inherits the standard handles, so it gets the pipe as its stdin. Once it has
//!   opened it, it replaces fd 0 with the null device, for the same reason as above.
//!
//! Previously we used TCP which is trivially cross platform and simple but this interferes with
//! some sandboxing mechanisms and thus wasn't reliable. Replacing stdin with a pipe keeps things
//! private and somewhat simple.

use anyhow::{Context, Result};
use tokio::process::{Child, Command};

/// The environment variable that tells the child which file descriptor the channel is.
///
/// Keep in sync with `js/src/child_process/index.ts`.
const IPC_FD_ENV: &str = "TURBOPACK_IPC_FD";

/// The parent's end of the channel.
#[cfg(unix)]
pub(crate) type Connection = tokio::net::UnixStream;

/// The parent's end of the channel.
#[cfg(windows)]
pub(crate) type Connection = tokio::net::windows::named_pipe::NamedPipeServer;

/// Spawns `cmd` with a channel, and returns the child and the parent's end of the channel.
///
/// This configures the child's stdin. The parent's copy of the child's end is closed before this
/// returns, so that reads from the [`Connection`] see EOF when the child exits.
#[cfg(unix)]
pub(crate) async fn spawn(mut cmd: Command) -> Result<(Child, Connection)> {
    use std::{
        os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd},
        process::Stdio,
    };

    use parking_lot::Mutex;

    /// Sets or clears the close-on-exec flag of `fd`.
    fn set_cloexec(fd: BorrowedFd<'_>, cloexec: bool) -> std::io::Result<()> {
        // SAFETY: `fd` is a valid, open file descriptor for the duration of these calls.
        let flags = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_GETFD) };
        if flags < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let flags = if cloexec {
            flags | libc::FD_CLOEXEC
        } else {
            flags & !libc::FD_CLOEXEC
        };
        // SAFETY: As above.
        if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, flags) } < 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    // Both ends are close-on-exec.
    let (parent, child_end) =
        std::os::unix::net::UnixStream::pair().context("creating a socket pair")?;
    parent
        .set_nonblocking(true)
        .context("making the socket non-blocking")?;
    let parent = Connection::from_std(parent).context("registering the socket")?;

    let mut child_end = OwnedFd::from(child_end);
    if child_end.as_raw_fd() <= 2 {
        // Only possible if this process closed its own stdio. Spawning replaces fds 0-2 in the
        // child, so move the channel out of their way.
        // SAFETY: `child_end` is a valid, open file descriptor.
        let fd = unsafe { libc::fcntl(child_end.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error()).context("duplicating the socket");
        }
        // SAFETY: `fcntl` returned a new file descriptor that nothing else owns.
        child_end = unsafe { OwnedFd::from_raw_fd(fd) };
    }

    // Passing the channel at its current fd number, rather than moving it to a fixed one, needs no
    // `pre_exec` hook. Such a hook would make the standard library `fork` this (possibly very
    // large) process instead of using `posix_spawn`.
    cmd.stdin(Stdio::null());
    cmd.env(IPC_FD_ENV, child_end.as_raw_fd().to_string());

    let child = {
        // The child only inherits the channel if it isn't close-on-exec. While it isn't, every
        // process spawned by this one inherits it, so serialize our own spawns to keep processes
        // from holding the channels of others open. Other spawns in this process could still
        // inherit it in this short window, which can only keep the channel open after the child
        // exits (see `NodeJsPoolProcess::recv`).
        static SPAWN_LOCK: Mutex<()> = Mutex::new(());
        let _guard = SPAWN_LOCK.lock();
        set_cloexec(child_end.as_fd(), false).context("making the socket inheritable")?;
        let child = cmd.spawn();
        // Close our copy while still holding the lock, so that the next spawn can't inherit it.
        drop(child_end);
        child
    };
    drop(cmd);
    Ok((child.context("spawning node pooled process")?, parent))
}

/// Spawns `cmd` with a channel, and returns the child and the parent's end of the channel.
///
/// This configures the child's stdin. The parent's copy of the child's end is closed before this
/// returns, so that reads from the [`Connection`] see EOF when the child exits.
#[cfg(windows)]
pub(crate) async fn spawn(mut cmd: Command) -> Result<(Child, Connection)> {
    use std::{
        fs::OpenOptions,
        os::windows::{fs::OpenOptionsExt, io::OwnedHandle},
        process::Stdio,
        sync::atomic::{AtomicU64, Ordering},
    };

    use tokio::net::windows::named_pipe::{PipeMode, ServerOptions};
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OVERLAPPED;

    // The process id and a counter make the name unique among the pipes of all processes.
    static NEXT_PIPE_ID: AtomicU64 = AtomicU64::new(0);
    let name = format!(
        r"\\.\pipe\turbopack-node-{}-{}",
        std::process::id(),
        NEXT_PIPE_ID.fetch_add(1, Ordering::Relaxed)
    );

    // Readable and writable from both ends (`PIPE_ACCESS_DUPLEX`) is tokio's default.
    // `first_pipe_instance` makes creation fail instead of joining a pipe someone else created
    // with this name, and `max_instances(1)` keeps anyone from creating another instance of ours.
    let server = ServerOptions::new()
        .first_pipe_instance(true)
        .max_instances(1)
        .reject_remote_clients(true)
        .pipe_mode(PipeMode::Byte)
        .create(&name)
        .context("creating a named pipe")?;

    // Open the child's end directly rather than with tokio's `ClientOptions`: a handle can only be
    // associated with one I/O completion port, and the child's libuv needs to associate it with
    // its own. It has to be overlapped for libuv to do concurrent reads and writes on it. Spawning
    // duplicates it as an inheritable handle, so it doesn't need to be inheritable here.
    let child_end = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(FILE_FLAG_OVERLAPPED)
        .open(&name)
        .context("opening the child's end of the named pipe")?;

    // The client is already connected, so this completes immediately.
    server
        .connect()
        .await
        .context("connecting the named pipe")?;

    cmd.stdin(Stdio::from(OwnedHandle::from(child_end)));
    cmd.env(IPC_FD_ENV, "0");
    let child = cmd.spawn();
    // `cmd` holds our copy of the child's end.
    drop(cmd);
    Ok((child.context("spawning node pooled process")?, server))
}
