//! Loads a small C library with the native imports ABI (`fixture/library.c`), built with the
//! host's C compiler, and calls it.
#![cfg(unix)]

use std::{
    ffi::CString,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::Command,
    sync::{LazyLock, mpsc},
    thread::{self, ThreadId},
    time::Duration,
};

use next_native_imports::{CallError, Library, Loaded, Status, load};

/// Builds the fixture with the given `-D` flags, under a name of its own.
fn build(name: &str, defines: &[&str]) -> PathBuf {
    let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixture/library.c");
    let library = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "next-native-imports-test-{name}-{}{}",
        std::process::id(),
        std::env::consts::DLL_SUFFIX
    ));
    let cc = std::env::var("CC").unwrap_or_else(|_| "cc".into());
    let status = Command::new(cc)
        .args(["-shared", "-fPIC", "-pthread"])
        .args(defines.iter().map(|define| format!("-D{define}")))
        .arg("-o")
        .arg(&library)
        .arg(&source)
        .status()
        .expect("the C compiler should run");
    assert!(status.success(), "the fixture should compile");
    library
}

/// The fixture, built once per test process.
static LIBRARY: LazyLock<PathBuf> = LazyLock::new(|| build("ok", &[]));

/// The fixture's first load. Every test loads it through this, since tests run concurrently.
static LOADED: LazyLock<Loaded> =
    LazyLock::new(|| load(&LIBRARY).expect("the fixture should load"));

fn library() -> &'static Library {
    LOADED.library
}

#[test]
fn loads_a_library_once() {
    assert!(LOADED.first);
    let second = load(&LIBRARY).expect("the fixture should load again");
    assert!(!second.first);
    assert!(std::ptr::eq(LOADED.library, second.library));
}

#[test]
fn reports_a_library_that_does_not_load() {
    let error = load(&PathBuf::from("/nonexistent/library.so"))
        .err()
        .expect("a missing library should fail to load");
    assert!(!error.opened);
    assert!(error.to_string().contains("/nonexistent/library.so"));
}

/// How many times the already-loaded library at `path` ran its `next_init`. Panics if it isn't
/// loaded.
fn init_calls(path: &Path) -> i32 {
    let path = CString::new(path.as_os_str().as_bytes()).unwrap();
    // SAFETY: `RTLD_NOLOAD` only looks the library up, and `fixture_init_calls` has this type.
    unsafe {
        let handle = libc::dlopen(path.as_ptr(), libc::RTLD_NOW | libc::RTLD_NOLOAD);
        assert!(!handle.is_null(), "the library should still be loaded");
        let symbol = libc::dlsym(handle, c"fixture_init_calls".as_ptr());
        assert!(!symbol.is_null());
        let init_calls: extern "C" fn() -> i32 = std::mem::transmute(symbol);
        let calls = init_calls();
        libc::dlclose(handle);
        calls
    }
}

#[test]
fn reports_a_failed_next_init_and_keeps_the_library() {
    let path = build("fail-init", &["FAIL_INIT"]);
    let error = load(&path).err().expect("next_init should fail");
    assert!(error.opened);
    assert_eq!(error.message, "next_init failed with status GUEST_ERROR");
    assert!(error.to_string().contains(&*path.to_string_lossy()));

    // The library stays loaded, and a second load returns the same error without opening or
    // initializing it again.
    let second = load(&path).err().expect("next_init should still fail");
    assert!(!second.opened);
    assert_eq!(second.message, error.message);
    assert_eq!(init_calls(&path), 1);
}

#[test]
fn reports_a_missing_symbol_and_keeps_the_library() {
    let path = build("no-call-async", &["OMIT_CALL_ASYNC"]);
    let error = load(&path)
        .err()
        .expect("a library without next_call_async should fail to load");
    assert!(error.opened);
    assert!(
        error
            .message
            .starts_with("it doesn't export `next_call_async`"),
        "{}",
        error.message
    );

    // The lookup fails before `next_init`, which never runs.
    let second = load(&path).err().expect("the load should still fail");
    assert!(!second.opened);
    assert_eq!(second.message, error.message);
    assert_eq!(init_calls(&path), 0);
}

#[test]
fn calls_by_id_and_maps_each_status() {
    let library = library();

    let output = library.call_sync(0, b"[\"Andrew\"]").expect("an OK call");
    assert_eq!(&*output, b"[\"Andrew\"]");

    let error = library.call_sync(1, b"[]").err().expect("a guest error");
    assert_eq!(error.status, Status::GuestError);
    assert_eq!(error.message, "refused");
    assert_eq!(error.stack, None);

    let error = library.call_sync(2, b"[]").err().expect("a panic");
    assert_eq!(error.status, Status::Panic);
    assert_eq!(error.message, "tripped");
    assert_eq!(error.stack.as_deref(), Some("goroutine 1 [running]"));

    let error = library
        .call_sync(3, b"[]")
        .err()
        .expect("an unknown status");
    assert_eq!(error.status, Status::Unknown(42));
    // Without a payload, the message is the status.
    assert_eq!(error.message, "status 42");

    let error = library.call_sync(4, b"[]").err().expect("a caller error");
    assert_eq!(error.status, Status::CallerError);
    assert_eq!(error.message, "Greet takes 1 argument (name), got 0");
    assert_eq!(error.stack, None);

    let error = library.call_sync(99, b"[]").err().expect("an unknown ID");
    assert_eq!(error.status, Status::AbiMismatch);
    assert_eq!(error.message, "unknown function ID 99");
}

/// Calls async function `id` and waits for its completion, with the thread it came from.
fn call_async(library: &Library, id: u32, args: &[u8]) -> (Result<Vec<u8>, CallError>, ThreadId) {
    let (sender, receiver) = mpsc::channel();
    library.call_async(id, args, move |result| {
        let _ = sender.send((result, thread::current().id()));
    });
    receiver
        .recv_timeout(Duration::from_secs(5))
        .expect("the call should complete")
}

#[test]
fn calls_async_functions_and_maps_each_status() {
    let library = library();
    let this_thread = thread::current().id();

    let (result, thread) = call_async(library, 0, b"[\"Andrew\"]");
    assert_eq!(result.expect("an OK call"), b"[\"Andrew\"]");
    assert_ne!(thread, this_thread);

    let (result, thread) = call_async(library, 1, b"[]");
    let error = result.expect_err("a guest error");
    assert_eq!(error.status, Status::GuestError);
    assert_eq!(error.message, "refused later");
    assert_eq!(error.stack, None);
    assert_ne!(thread, this_thread);

    let (result, _) = call_async(library, 2, b"[]");
    let error = result.expect_err("a panic");
    assert_eq!(error.status, Status::Panic);
    assert_eq!(error.message, "tripped later");
    assert_eq!(error.stack.as_deref(), Some("goroutine 7 [running]"));

    // A call that can't start completes before `call_async` returns, on this thread.
    let (result, thread) = call_async(library, 3, b"[]");
    let error = result.expect_err("a call that didn't start");
    assert_eq!(error.status, Status::CallerError);
    assert_eq!(error.message, "invalid arguments");
    assert_eq!(thread, this_thread);

    let (result, _) = call_async(library, 99, b"[]");
    let error = result.expect_err("an unknown ID");
    assert_eq!(error.status, Status::AbiMismatch);
    assert_eq!(error.message, "unknown function ID 99");
}

#[test]
fn completes_concurrent_async_calls() {
    let library = library();
    let (sender, receiver) = mpsc::channel();
    for i in 0..16 {
        let sender = sender.clone();
        library.call_async(0, format!("[{i}]").as_bytes(), move |result| {
            let _ = sender.send(result.expect("an OK call"));
        });
    }
    let mut outputs = (0..16)
        .map(|_| {
            String::from_utf8(
                receiver
                    .recv_timeout(Duration::from_secs(5))
                    .expect("each call should complete"),
            )
            .unwrap()
        })
        .collect::<Vec<_>>();
    outputs.sort_by_key(|output| output.trim_matches(['[', ']']).parse::<u32>().unwrap());
    assert_eq!(
        outputs,
        (0..16).map(|i| format!("[{i}]")).collect::<Vec<_>>()
    );
}
