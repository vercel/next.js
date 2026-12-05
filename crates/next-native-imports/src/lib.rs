//! Native imports, engine-neutral: loads a native library that a page on the native RSC runtime
//! imports (a Go package compiled into a C shared library), gives it the host's vtable, and calls
//! its functions, synchronously or asynchronously, by function ID with bytes in and bytes out.
//!
//! A library is loaded once per process and never unloaded: a Go runtime can't be. Its host
//! vtable is static, because the library keeps the pointer. The engine bindings (such as
//! `next-native-imports-napi` for Node) sit on top of this crate.
//!
//! The ABI, as the generated Go `main` package exports it:
//! - `next_init(host: *const HostVtable) -> i32`, called once, before any call;
//! - `next_call_sync(id: u32, args: *const u8, args_len: usize, out: *mut *mut u8, out_len: *mut
//!   usize) -> i32`, which returns 0 on OK or a [`Status`] otherwise. The output buffer comes from
//!   the vtable's `alloc`, and the host frees it. On failure, it holds an `ErrorPayload` as JSON,
//!   or is null for a call before `next_init`;
//! - `next_call_async(id: u32, args: *const u8, args_len: usize, call_id: u64, out: *mut *mut u8,
//!   out_len: *mut usize) -> i32`, for a function whose first parameter is a Go `context.Context`.
//!   It starts the call and returns: on OK, the result arrives later through the vtable's
//!   `complete`, exactly once, from any thread; any other status means the call never started, with
//!   the error payload in `out`, as for `next_call_sync`.

use std::{
    collections::HashMap,
    ffi::c_void,
    fmt,
    mem::ManuallyDrop,
    path::{Path, PathBuf},
    sync::{
        LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use serde::Deserialize;

/// What the host gives the library. The layout is part of the ABI (`next_host` in the
/// generated `main` package).
#[repr(C)]
struct HostVtable {
    ctx: *mut c_void,
    /// Never returns null: the host aborts when it's out of memory.
    alloc: unsafe extern "C" fn(ctx: *mut c_void, size: usize) -> *mut c_void,
    /// Completes an async call, from any thread. `out` was allocated with `alloc`, and the host
    /// frees it.
    complete: unsafe extern "C" fn(
        ctx: *mut c_void,
        call_id: u64,
        status: i32,
        out: *mut u8,
        out_len: usize,
    ),
}

// SAFETY: the only vtable is `HOST`, which is immutable and whose `ctx` is null.
unsafe impl Sync for HostVtable {}

/// Output buffers are allocated with `malloc`, so one allocation per call, freed by
/// [`HostBuffer`]. Aborts the process when `malloc` fails.
unsafe extern "C" fn host_alloc(_ctx: *mut c_void, size: usize) -> *mut c_void {
    // SAFETY: `malloc` has no preconditions. A zero-sized request still gets a pointer to
    // free.
    let ptr = unsafe { libc::malloc(size.max(1)) };
    if ptr.is_null() {
        std::process::abort();
    }
    ptr
}

/// What an async call calls back with: the encoded result, or the call's error.
pub type Completion = Box<dyn FnOnce(Result<Vec<u8>, CallError>) + Send>;

/// The async calls in flight, by call ID, in every library.
static PENDING: LazyLock<Mutex<HashMap<u64, Completion>>> = LazyLock::new(Default::default);

static NEXT_CALL_ID: AtomicU64 = AtomicU64::new(1);

fn take_pending(call_id: u64) -> Option<Completion> {
    PENDING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&call_id)
}

/// Called by a library, from one of its threads, when an async call finishes. A panic here
/// can't unwind into the library, so it aborts the process.
unsafe extern "C" fn host_complete(
    _ctx: *mut c_void,
    call_id: u64,
    status: i32,
    out: *mut u8,
    out_len: usize,
) {
    // SAFETY: the library allocated `out` with `HOST.alloc`, `out_len` bytes long, or left it
    // null.
    let output = unsafe { HostBuffer::from_raw(out, out_len) };
    let result = match check(status) {
        Ok(()) => Ok(output.to_vec()),
        Err(status) => Err(CallError::new(status, &output)),
    };
    drop(output);
    // A call ID the host doesn't know has nothing to complete.
    if let Some(on_complete) = take_pending(call_id) {
        on_complete(result);
    }
}

static HOST: HostVtable = HostVtable {
    ctx: std::ptr::null_mut(),
    alloc: host_alloc,
    complete: host_complete,
};

type Init = unsafe extern "C" fn(host: *const HostVtable) -> i32;
type CallSync = unsafe extern "C" fn(
    id: u32,
    args: *const u8,
    args_len: usize,
    out: *mut *mut u8,
    out_len: *mut usize,
) -> i32;
type CallAsync = unsafe extern "C" fn(
    id: u32,
    args: *const u8,
    args_len: usize,
    call_id: u64,
    out: *mut *mut u8,
    out_len: *mut usize,
) -> i32;

/// A loaded library. It lives for the rest of the process.
pub struct Library {
    call_sync: CallSync,
    call_async: CallAsync,
}

/// A library that was opened: loaded, or the message of the failure that followed opening it.
type Opened = Result<&'static Library, String>;

/// The libraries opened so far, by path. Never removed from: libraries aren't unloaded, and
/// one whose symbol lookup or `next_init` failed isn't opened or initialized again.
static LIBRARIES: LazyLock<Mutex<HashMap<PathBuf, Opened>>> = LazyLock::new(Default::default);

/// The result of [`load`].
pub struct Loaded {
    pub library: &'static Library,
    /// Whether this call loaded the library. A later load of the same path, from any thread,
    /// returns the same library without loading or initializing it again.
    pub first: bool,
}

/// Loads the library at `path` and initializes it, once per process.
pub fn load(path: &Path) -> Result<Loaded, LoadError> {
    let mut libraries = LIBRARIES.lock().unwrap_or_else(|e| e.into_inner());
    let error = |message: String, opened: bool| LoadError {
        path: path.to_owned(),
        message,
        opened,
    };
    if let Some(opened) = libraries.get(path) {
        return match opened {
            &Ok(library) => Ok(Loaded {
                library,
                first: false,
            }),
            Err(message) => Err(error(message.clone(), false)),
        };
    }
    // SAFETY: loading a library runs its initializers. Native imports are trusted code, like
    // any Node addon.
    let library =
        unsafe { libloading::Library::new(path) }.map_err(|e| error(e.to_string(), false))?;
    // Never unloaded, even if a lookup or `next_init` below fails: its constructor may have
    // started a Go runtime. The function pointers below, and the runtime, stay valid.
    let library = ManuallyDrop::new(library);
    let opened = initialize(&library);
    libraries.insert(path.to_owned(), opened.clone());
    match opened {
        Ok(library) => Ok(Loaded {
            library,
            first: true,
        }),
        Err(message) => Err(error(message, true)),
    }
}

/// Looks up the ABI's functions in a library that was just opened, and calls its `next_init`.
fn initialize(library: &libloading::Library) -> Opened {
    // SAFETY: the symbols have these types in the ABI.
    let (init, call_sync, call_async) = unsafe {
        (
            symbol::<Init>(library, "next_init")?,
            symbol::<CallSync>(library, "next_call_sync")?,
            symbol::<CallAsync>(library, "next_call_async")?,
        )
    };
    // SAFETY: `HOST` is static, so it outlives the library, which keeps the pointer.
    if let Err(status) = check(unsafe { init(&HOST) }) {
        return Err(format!("next_init failed with status {status}"));
    }
    Ok(Box::leak(Box::new(Library {
        call_sync,
        call_async,
    })))
}

/// # Safety
/// The symbol `name`, if the library exports it, has type `T`.
unsafe fn symbol<T: Copy>(library: &libloading::Library, name: &str) -> Result<T, String> {
    // SAFETY: see the function's contract.
    unsafe { library.get::<T>(name.as_bytes()) }
        .map(|symbol| *symbol)
        .map_err(|e| format!("it doesn't export `{name}` ({e})"))
}

impl Library {
    /// Calls function `id` with the encoded arguments and returns the encoded result.
    pub fn call_sync(&self, id: u32, args: &[u8]) -> Result<HostBuffer, CallError> {
        let mut out: *mut u8 = std::ptr::null_mut();
        let mut out_len: usize = 0;
        // SAFETY: `args` is valid for its length during the call, and the library writes the
        // output buffer, allocated with `HOST.alloc`, and its length.
        let status =
            unsafe { (self.call_sync)(id, args.as_ptr(), args.len(), &mut out, &mut out_len) };
        // SAFETY: the library allocated `out` with `HOST.alloc`, `out_len` bytes long, or left
        // it null.
        let output = unsafe { HostBuffer::from_raw(out, out_len) };
        match check(status) {
            Ok(()) => Ok(output),
            Err(status) => Err(CallError::new(status, &output)),
        }
    }

    /// Starts a call of async function `id` with the encoded arguments. `on_complete` is
    /// called exactly once with the encoded result: later, on one of the library's threads,
    /// or before this returns, on this thread, if the call can't start.
    pub fn call_async(
        &self,
        id: u32,
        args: &[u8],
        on_complete: impl FnOnce(Result<Vec<u8>, CallError>) + Send + 'static,
    ) {
        let call_id = NEXT_CALL_ID.fetch_add(1, Ordering::Relaxed);
        // Registered first: the completion can arrive before `next_call_async` returns.
        PENDING
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(call_id, Box::new(on_complete));
        let mut out: *mut u8 = std::ptr::null_mut();
        let mut out_len: usize = 0;
        // SAFETY: as for `call_sync`. The library copies `args` before returning.
        let status = unsafe {
            (self.call_async)(
                id,
                args.as_ptr(),
                args.len(),
                call_id,
                &mut out,
                &mut out_len,
            )
        };
        // SAFETY: as for `call_sync`.
        let output = unsafe { HostBuffer::from_raw(out, out_len) };
        if let Err(status) = check(status) {
            // The call never started, so no completion follows.
            if let Some(on_complete) = take_pending(call_id) {
                on_complete(Err(CallError::new(status, &output)));
            }
        }
    }
}

/// An output buffer the library allocated with the host's `alloc`. Freed on drop.
pub struct HostBuffer {
    ptr: *mut u8,
    len: usize,
}

impl HostBuffer {
    /// # Safety
    /// `ptr` is null, or was allocated by `host_alloc` and is valid for `len` bytes.
    unsafe fn from_raw(ptr: *mut u8, len: usize) -> Self {
        HostBuffer { ptr, len }
    }
}

impl std::ops::Deref for HostBuffer {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        if self.ptr.is_null() {
            &[]
        } else {
            // SAFETY: see `from_raw`.
            unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
        }
    }
}

impl Drop for HostBuffer {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            // SAFETY: allocated with `malloc` by `host_alloc`.
            unsafe { libc::free(self.ptr.cast()) }
        }
    }
}

/// A failed call's status, as the library returns it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    /// The function returned an error.
    GuestError,
    /// The function panicked. The payload has the language's stack.
    Panic,
    /// The host and the library don't agree: an unknown function ID, a call before
    /// `next_init`, or a sync call of an async function or the reverse.
    AbiMismatch,
    /// The call was wrong, rather than the function failing: arguments that don't fit its
    /// parameters, or a result that can't be encoded.
    CallerError,
    Unknown(i32),
}

/// Maps the status a library returned: 0 is OK, 1 a guest error, 2 a panic, 3 an ABI mismatch,
/// 4 a caller error, and anything else an unknown failure.
fn check(status: i32) -> Result<(), Status> {
    match status {
        0 => Ok(()),
        1 => Err(Status::GuestError),
        2 => Err(Status::Panic),
        3 => Err(Status::AbiMismatch),
        4 => Err(Status::CallerError),
        status => Err(Status::Unknown(status)),
    }
}

impl Status {
    /// The status as the library returns it.
    fn code(self) -> i32 {
        match self {
            Status::GuestError => 1,
            Status::Panic => 2,
            Status::AbiMismatch => 3,
            Status::CallerError => 4,
            Status::Unknown(status) => status,
        }
    }
}

impl fmt::Display for Status {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Status::GuestError => f.write_str("GUEST_ERROR"),
            Status::Panic => f.write_str("PANIC"),
            Status::AbiMismatch => f.write_str("ABI_MISMATCH"),
            Status::CallerError => f.write_str("CALLER_ERROR"),
            Status::Unknown(status) => write!(f, "unknown status {status}"),
        }
    }
}

/// The payload of a failed call.
#[derive(Deserialize)]
struct ErrorPayload {
    message: String,
    #[serde(default)]
    stack: Option<String>,
}

/// A failed call.
#[derive(Debug)]
pub struct CallError {
    pub status: Status,
    pub message: String,
    /// The guest language's stack, for a panic.
    pub stack: Option<String>,
}

impl CallError {
    fn new(status: Status, payload: &[u8]) -> Self {
        match serde_json::from_slice::<ErrorPayload>(payload) {
            Ok(ErrorPayload { message, stack }) => CallError {
                status,
                message,
                stack: stack.filter(|stack| !stack.is_empty()),
            },
            // Some failures have no payload, such as a call before `next_init`.
            Err(_) if payload.is_empty() => CallError {
                status,
                message: format!("status {}", status.code()),
                stack: None,
            },
            Err(_) => CallError {
                status,
                message: String::from_utf8_lossy(payload).into_owned(),
                stack: None,
            },
        }
    }
}

/// A library that couldn't be loaded or initialized.
#[derive(Debug)]
pub struct LoadError {
    pub path: PathBuf,
    pub message: String,
    /// Whether this call opened the library, running its constructors (a Go runtime starts
    /// there), before its symbol lookup or `next_init` failed. A later load of the same path
    /// returns the same error without opening the library again.
    pub opened: bool,
}

impl fmt::Display for LoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Unable to load the native library {}: {}",
            self.path.display(),
            self.message
        )
    }
}

impl std::error::Error for LoadError {}
