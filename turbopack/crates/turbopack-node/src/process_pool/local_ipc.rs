use std::{io, path::PathBuf};

use interprocess::local_socket::{GenericFilePath, ListenerOptions, ToFsName, tokio::Listener};

pub(super) struct WorkerListener {
    pub(super) listener: Listener,
    pub(super) path: PathBuf,
    // Keep the private directory alive until the listener has reclaimed the socket on drop.
    #[cfg(unix)]
    _socket_dir: tempfile::TempDir,
}

impl WorkerListener {
    pub(super) fn bind() -> io::Result<Self> {
        #[cfg(unix)]
        {
            Self::bind_unix(&std::env::temp_dir())
        }
        #[cfg(windows)]
        {
            // interprocess uses byte-mode pipes that reject remote clients by default.
            let path = PathBuf::from(format!(
                r"\\.\pipe\turbopack-{:032x}",
                rand::random::<u128>()
            ));
            let listener = Self::listen(&path)?;
            Ok(Self { listener, path })
        }
    }

    #[cfg(unix)]
    fn bind_unix(temp_root: &std::path::Path) -> io::Result<Self> {
        use std::{fs::Permissions, os::unix::fs::PermissionsExt};

        const PREFIX: &str = "tp-";
        const RANDOM_LEN: usize = 8;
        const SOCKET: &str = "s";
        // macOS/BSD sun_path holds 104 bytes including the trailing NUL (Linux: 108).
        const MAX_PATH_LEN: usize = 103;
        const SUFFIX_LEN: usize = PREFIX.len() + RANDOM_LEN + "/".len() + SOCKET.len();

        let temp_root = std::path::absolute(temp_root)?;
        // Node reads the argument as a UTF-8 string. Use a short, UTF-8 root if TMPDIR
        // cannot be passed to Node verbatim or leaves too little room for the socket path.
        let root = if temp_root
            .to_str()
            .is_some_and(|root| root.len() + "/".len() + SUFFIX_LEN <= MAX_PATH_LEN)
        {
            &temp_root
        } else {
            std::path::Path::new("/tmp")
        };
        let socket_dir = tempfile::Builder::new()
            .prefix(PREFIX)
            .rand_bytes(RANDOM_LEN)
            .permissions(Permissions::from_mode(0o700))
            .tempdir_in(root)?;
        let path = socket_dir.path().join(SOCKET);
        let listener = Self::listen(&path)?;
        Ok(Self {
            listener,
            path,
            _socket_dir: socket_dir,
        })
    }

    fn listen(path: &std::path::Path) -> io::Result<Listener> {
        ListenerOptions::new()
            .name(path.to_fs_name::<GenericFilePath>()?)
            .create_tokio()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::{os::unix::fs::PermissionsExt, path::PathBuf};

    use interprocess::local_socket::{
        GenericFilePath, ToFsName,
        tokio::{Stream, prelude::*},
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::WorkerListener;

    #[tokio::test]
    async fn endpoint_is_private_and_reclaimed_on_drop() {
        let worker = WorkerListener::bind().unwrap();
        let path = worker.path.clone();
        let dir = path.parent().unwrap();
        assert!(path.exists());
        assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o077, 0);
        drop(worker);
        assert!(!dir.exists());
    }

    #[tokio::test]
    async fn long_temp_root_does_not_prevent_connection() {
        let long_root = PathBuf::from("/tmp").join("a".repeat(110));
        let worker = WorkerListener::bind_unix(&long_root).unwrap();
        let path = worker.path.clone();
        assert!(!path.starts_with(long_root));

        let mut client = Stream::connect(path.as_path().to_fs_name::<GenericFilePath>().unwrap())
            .await
            .unwrap();
        let mut server = worker.listener.accept().await.unwrap();
        drop(worker);
        assert!(!path.parent().unwrap().exists());
        client.write_u8(42).await.unwrap();
        assert_eq!(server.read_u8().await.unwrap(), 42);
    }
}
