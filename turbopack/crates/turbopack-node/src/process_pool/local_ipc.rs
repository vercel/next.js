use std::{
    io,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result};
use interprocess::local_socket::{GenericFilePath, ListenerOptions, ToFsName, tokio::Listener};

pub(super) struct WorkerListener {
    pub(super) listener: Listener,
    pub(super) path: PathBuf,
    // Keep the private directory alive until the listener has reclaimed the socket on drop.
    #[cfg(unix)]
    _socket_dir: tempfile::TempDir,
}

impl WorkerListener {
    #[cfg(unix)]
    pub(super) fn bind() -> Result<Self> {
        use std::{fs::Permissions, os::unix::fs::PermissionsExt};

        const PREFIX: &str = "tp-";
        const RANDOM_LEN: usize = 8;
        const SOCKET: &str = "s";
        // macOS/BSD allows 103 path bytes plus NUL. Leave room for `/<prefix><random>/<socket>`.
        const MAX_ROOT_LEN: usize = 103 - (PREFIX.len() + RANDOM_LEN + SOCKET.len() + 2);

        let temp_root = std::path::absolute(std::env::temp_dir())
            .context("resolving the temporary directory for Node.js worker IPC")?;
        // Node receives the path as a UTF-8 argument.
        let root = match temp_root.to_str() {
            Some(root) if root.len() <= MAX_ROOT_LEN => &temp_root,
            _ => Path::new("/tmp"),
        };
        let bind_context = || {
            format!(
                "creating local IPC listener for Node.js worker in {}; to use a different \
                 directory, set TMPDIR to a short, writable path that supports Unix sockets",
                root.display()
            )
        };
        let socket_dir = tempfile::Builder::new()
            .prefix(PREFIX)
            .rand_bytes(RANDOM_LEN)
            // Only the owner may read, write, or traverse the directory.
            .permissions(Permissions::from_mode(0o700))
            .tempdir_in(root)
            .with_context(bind_context)?;
        let path = socket_dir.path().join(SOCKET);
        let listener = Self::listen(&path).with_context(bind_context)?;
        Ok(Self {
            listener,
            path,
            _socket_dir: socket_dir,
        })
    }

    #[cfg(windows)]
    pub(super) fn bind() -> Result<Self> {
        // interprocess uses byte-mode pipes that reject remote clients by default.
        let path = PathBuf::from(format!(
            r"\\.\pipe\turbopack-{:032x}",
            rand::random::<u128>()
        ));
        let listener =
            Self::listen(&path).context("creating local IPC listener for Node.js worker")?;
        Ok(Self { listener, path })
    }

    fn listen(path: &Path) -> io::Result<Listener> {
        ListenerOptions::new()
            .name(path.to_fs_name::<GenericFilePath>()?)
            .create_tokio()
    }
}
