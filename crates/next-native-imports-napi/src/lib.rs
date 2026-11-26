//! The Node binding of native imports: `next-native-imports` through napi, built by
//! `packages/next-native-imports` into the native imports addon, for the native RSC runtime's
//! Node engine fork.

use std::path::Path;

use napi::{
    Env,
    bindgen_prelude::{Buffer, External, Object, Uint8Array},
};
use napi_derive::napi;
use next_native_imports::{CallError, Library, Status};

/// Loads the library at `path`, once per process: a later load, from any thread, returns the
/// same library.
///
/// `node_default_signals` are the exit signals that are still on Node's default handler, that
/// is, without JS listeners. Only JS knows which ones those are.
#[napi]
pub fn load(
    path: String,
    node_default_signals: Vec<String>,
) -> napi::Result<External<&'static Library>> {
    let signals: Vec<_> = node_default_signals
        .iter()
        .filter_map(|name| match name.as_str() {
            "SIGINT" => Some(libc::SIGINT),
            "SIGTERM" => Some(libc::SIGTERM),
            _ => None,
        })
        .collect();
    // Opening the library starts its Go runtime, whether or not the load then succeeds.
    match next_native_imports::load(Path::new(&path)) {
        Ok(loaded) => {
            if loaded.first {
                restore_exit_signals(&signals);
            }
            Ok(External::new(loaded.library))
        }
        Err(error) => {
            if error.opened {
                restore_exit_signals(&signals);
            }
            Err(napi::Error::from_reason(error.to_string()))
        }
    }
}

/// A call's result: the output on `"ok"`, and otherwise the error's message and the guest's
/// stack, if any.
#[napi(object)]
pub struct CallResult {
    /// `"ok"`, `"guest-error"`, `"panic"`, `"abi-mismatch"`, `"caller-error"`, or `"unknown"`.
    pub status: String,
    pub output: Option<Buffer>,
    pub message: Option<String>,
    pub stack: Option<String>,
}

/// Calls function `id` of a loaded library synchronously with the encoded arguments.
#[napi]
pub fn call_sync(library: &External<&'static Library>, id: u32, args: Uint8Array) -> CallResult {
    // Copied into a JS buffer; the host allocation is freed when the output drops.
    call_result(library.call_sync(id, &args).map(|output| output.to_vec()))
}

/// Calls async function `id` of a loaded library with the encoded arguments, and returns a
/// Promise of its [`CallResult`]. The library completes the call on one of its threads; the
/// Promise settles on Node's thread, and keeps the event loop alive until then.
#[napi]
pub fn call_async<'env>(
    env: &'env Env,
    library: &External<&'static Library>,
    id: u32,
    args: Uint8Array,
) -> napi::Result<Object<'env>> {
    let (deferred, promise) = env.create_deferred()?;
    library.call_async(id, &args, move |result| {
        deferred.resolve(move |_env| Ok(call_result(result)));
    });
    Ok(promise)
}

fn call_result(result: Result<Vec<u8>, CallError>) -> CallResult {
    match result {
        Ok(output) => CallResult {
            status: "ok".into(),
            output: Some(Buffer::from(output)),
            message: None,
            stack: None,
        },
        Err(error) => CallResult {
            status: match error.status {
                Status::GuestError => "guest-error",
                Status::Panic => "panic",
                Status::AbiMismatch => "abi-mismatch",
                Status::CallerError => "caller-error",
                Status::Unknown(_) => "unknown",
            }
            .into(),
            output: None,
            message: Some(error.message),
            stack: error.stack,
        },
    }
}

/// macOS: when Go's c-shared runtime loads, it re-sets every existing signal handler with
/// `SA_ONSTACK` by reading it and writing it back. macOS's `sigaction` doesn't report
/// `SA_RESETHAND` when read, so the write-back drops it. Node's default SIGINT/SIGTERM handler
/// resets stdio and re-raises the signal, relying on `SA_RESETHAND` to restore the default
/// action first; without it, the re-raise re-enters the handler forever, and Ctrl-C or SIGTERM
/// spins instead of exiting. So put the flags back on the signals still on Node's default
/// handler. A signal with a JS listener belongs to libuv, which doesn't use `SA_RESETHAND`.
/// Linux reports the flag, so nothing changes there.
#[cfg(target_os = "macos")]
fn restore_exit_signals(signals: &[libc::c_int]) {
    for &signal in signals {
        // SAFETY: reads and writes the process's action for `signal`, keeping the handler.
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            if libc::sigaction(signal, std::ptr::null(), &mut action) != 0 {
                continue;
            }
            if action.sa_sigaction == libc::SIG_DFL || action.sa_sigaction == libc::SIG_IGN {
                continue;
            }
            action.sa_flags |= libc::SA_RESETHAND | libc::SA_ONSTACK;
            libc::sigaction(signal, &action, std::ptr::null_mut());
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn restore_exit_signals(_signals: &[libc::c_int]) {}
