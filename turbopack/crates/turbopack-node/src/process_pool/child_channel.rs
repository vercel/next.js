//! A private, bidirectional IPC channel to a Node.js child process, passed to the child as its
//! stdin.
//!
//! Sandboxes that coding agents run in commonly block loopback TCP, binding or connecting to Unix
//! domain sockets at a path, and connecting to existing named pipes. None of that is needed here:
//! the parent creates both ends of the channel and the child inherits one of them, the same way it
//! inherits regular stdio pipes. That also makes the channel private to the child, so there is no
//! handshake to authenticate it.
//!
//! - On Unix this is a `socketpair(2)`. libuv creates `stdio: 'pipe'` handles the same way, so
//!   environments that can run Node.js tooling at all allow it.
//! - On Windows this is a duplex named pipe with a random name, configured like the pipes Rust's
//!   standard library creates for [`Stdio::piped`] (a first and only instance that rejects remote
//!   clients), but readable and writable from both ends.
//!
//! The child opens fd 0 as a duplex `net.Socket` (see `js/src/child_process/index.ts`).

use std::process::Stdio;

use anyhow::Result;

/// The parent's end of the channel.
#[cfg(unix)]
pub(crate) type Connection = tokio::net::UnixStream;

/// The parent's end of the channel.
#[cfg(windows)]
pub(crate) type Connection = tokio::net::windows::named_pipe::NamedPipeServer;

/// Creates a channel, returning the parent's end and the child's end to pass as its stdin.
///
/// The returned [`Stdio`] must be dropped once the child is spawned (e.g. by dropping the
/// `Command`). Otherwise the parent keeps the child's end open, and reads from the [`Connection`]
/// won't see EOF when the child exits.
#[cfg(unix)]
pub(crate) async fn create() -> Result<(Connection, Stdio)> {
    use std::os::fd::OwnedFd;

    use anyhow::Context;

    // Both ends are close-on-exec. Spawning dups the child's end onto fd 0, which clears that flag
    // for the child only, so it can't leak into other processes spawned concurrently.
    let (parent, child) =
        std::os::unix::net::UnixStream::pair().context("creating a socket pair")?;
    parent
        .set_nonblocking(true)
        .context("making the socket non-blocking")?;
    let parent = Connection::from_std(parent).context("registering the socket")?;
    Ok((parent, Stdio::from(OwnedFd::from(child))))
}

/// Creates a channel, returning the parent's end and the child's end to pass as its stdin.
///
/// The returned [`Stdio`] must be dropped once the child is spawned (e.g. by dropping the
/// `Command`). Otherwise the parent keeps the child's end open, and reads from the [`Connection`]
/// won't see EOF when the child exits.
#[cfg(windows)]
pub(crate) async fn create() -> Result<(Connection, Stdio)> {
    use std::{
        fs::OpenOptions,
        os::windows::{fs::OpenOptionsExt, io::OwnedHandle},
    };

    use anyhow::Context;
    use tokio::net::windows::named_pipe::{PipeMode, ServerOptions};
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OVERLAPPED;

    let mut random = [0u8; 16];
    getrandom::fill(&mut random).context("generating a pipe name")?;
    let name = format!(
        r"\\.\pipe\turbopack-node-{}-{:032x}",
        std::process::id(),
        u128::from_ne_bytes(random)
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
    let child = OpenOptions::new()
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

    Ok((server, Stdio::from(OwnedHandle::from(child))))
}
