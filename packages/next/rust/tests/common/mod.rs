//! Helpers for the integration tests: start the example worker the way Next.js does and
//! talk to it over real sockets.

#![allow(dead_code)] // each test file uses a different subset

pub mod reply;

use std::{
    io::{BufRead, BufReader, Write},
    net::{SocketAddr, TcpStream},
    path::PathBuf,
    process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio},
    sync::{Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

pub use reply::{Reply, read_reply};

pub const TOKEN: &str = "feedfacecafebeef0123456789abcdef";

/// The compiled `examples/hello.rs`.
///
/// Cargo decides where artifacts live (and has changed that layout between releases), so
/// ask it: build the example and read the executable path from its JSON output. This is a
/// no-op when the example is up to date.
pub fn example_binary() -> PathBuf {
    static PATH: OnceLock<PathBuf> = OnceLock::new();
    PATH.get_or_init(|| {
        let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
        let mut command = Command::new(cargo);
        command
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .args(["build", "--offline", "--example", "hello"])
            .args(["--message-format", "json-render-diagnostics"])
            .stderr(Stdio::inherit());
        if !cfg!(debug_assertions) {
            command.arg("--release");
        }
        let output = command.output().expect("run cargo to build the example");
        assert!(output.status.success(), "building the example failed");
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter(|line| line.contains(r#""reason":"compiler-artifact""#))
            .filter(|line| line.contains(r#""kind":["example"]"#))
            .find_map(|line| {
                let rest = &line[line.find(r#""executable":""#)? + r#""executable":""#.len()..];
                let path = &rest[..rest.find('"')?];
                // Paths are plain here; unescape the only escape a path can contain.
                Some(PathBuf::from(path.replace("\\\\", "\\")))
            })
            .expect("cargo reported no example executable")
    })
    .clone()
}

/// A running worker process.
pub struct Worker {
    child: Child,
    stdin: Option<ChildStdin>,
    _stdout: BufReader<ChildStdout>,
    stderr: Arc<Mutex<String>>,
    pub port: u16,
    pub token: String,
}

impl Worker {
    /// Starts the worker with a token and waits for its ready line, checking its exact shape.
    pub fn start() -> Self {
        let mut child = Command::new(example_binary())
            .env("__NEXT_GO_TOKEN", TOKEN)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("start the example worker");
        let mut stdout = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        stdout.read_line(&mut line).expect("read the ready line");
        let prefix = format!("\x1eNEXT_GO_READY:{TOKEN}:");
        let port = line
            .strip_prefix(&prefix)
            .and_then(|rest| rest.strip_suffix('\n'))
            .and_then(|port| port.parse::<u16>().ok())
            .filter(|&port| port != 0)
            .unwrap_or_else(|| panic!("unexpected ready line {line:?}"));

        let stderr = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&stderr);
        let mut pipe = BufReader::new(child.stderr.take().unwrap());
        thread::spawn(move || {
            let mut line = String::new();
            while pipe.read_line(&mut line).unwrap_or(0) > 0 {
                sink.lock().unwrap().push_str(&line);
                line.clear();
            }
        });
        Worker {
            stdin: child.stdin.take(),
            child,
            _stdout: stdout,
            stderr,
            port,
            token: TOKEN.to_owned(),
        }
    }

    pub fn addr(&self) -> SocketAddr {
        SocketAddr::from(([127, 0, 0, 1], self.port))
    }

    pub fn connect(&self) -> Conn {
        Conn::new(TcpStream::connect(self.addr()).expect("connect to the worker"))
    }

    /// The request line and the headers Next.js adds, without the final blank line.
    pub fn head(&self, method: &str, path: &str, matched: &str) -> String {
        format!(
            "{method} {path} HTTP/1.1\r\nhost: localhost\r\nx-next-internal-go-token: \
             {}\r\nx-matched-path: {matched}\r\n",
            self.token
        )
    }

    /// One request on a fresh connection, with a body sent as a sized body when present.
    pub fn call(&self, method: &str, path: &str, matched: &str, body: Option<&[u8]>) -> Reply {
        let mut request = self.head(method, path, matched);
        if let Some(body) = body {
            request.push_str(&format!("content-length: {}\r\n", body.len()));
        }
        request.push_str("\r\n");
        let mut bytes = request.into_bytes();
        bytes.extend_from_slice(body.unwrap_or_default());
        let mut conn = self.connect();
        conn.send(&bytes);
        conn.read(method == "HEAD").expect("a response")
    }

    pub fn stderr(&self) -> String {
        self.stderr.lock().unwrap().clone()
    }

    pub fn close_stdin(&mut self) {
        self.stdin = None;
    }

    /// Waits for the process to exit, up to `limit`.
    pub fn wait_for_exit(&mut self, limit: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + limit;
        loop {
            if let Some(status) = self.child.try_wait().expect("poll the worker") {
                return Some(status);
            }
            if Instant::now() > deadline {
                return None;
            }
            thread::sleep(Duration::from_millis(5));
        }
    }

    /// Closes stdin and waits for the process to exit.
    pub fn stop(mut self) -> (ExitStatus, Duration) {
        let started = Instant::now();
        self.close_stdin();
        let status = self
            .wait_for_exit(Duration::from_secs(10))
            .expect("the worker exits after stdin closes");
        (status, started.elapsed())
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// One TCP connection to the worker.
pub struct Conn {
    reader: BufReader<TcpStream>,
}

impl Conn {
    pub fn new(stream: TcpStream) -> Self {
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        Conn {
            reader: BufReader::new(stream),
        }
    }

    pub fn send(&mut self, bytes: &[u8]) {
        self.try_send(bytes).expect("send the request");
    }

    pub fn try_send(&mut self, bytes: &[u8]) -> std::io::Result<()> {
        let stream = self.reader.get_mut();
        stream.write_all(bytes)?;
        stream.flush()
    }

    /// The next response, or `None` if the connection closed or reset first.
    pub fn read(&mut self, head_only: bool) -> Option<Reply> {
        read_reply(&mut self.reader, head_only)
    }

    /// Whether the peer closed the connection: the next read ends without data.
    pub fn is_closed(&mut self) -> bool {
        match self.reader.fill_buf() {
            Ok(buffered) => buffered.is_empty(),
            Err(error) => {
                error.kind() != std::io::ErrorKind::WouldBlock
                    && error.kind() != std::io::ErrorKind::TimedOut
            }
        }
    }
}
