use std::env;

fn main() {
    // Read from `CARGO_CFG_*`: inside a build script, `#[cfg(...)]` describes the host.
    let is_macos_target = env::var("CARGO_CFG_TARGET_OS").is_ok_and(|value| value == "macos");
    if is_macos_target {
        // As in `next-napi-bindings`: napi-build adds a GCC-specific flag on macOS, so link
        // the Node symbols lazily here instead.
        println!("cargo:rustc-cdylib-link-arg=-undefined");
        println!("cargo:rustc-cdylib-link-arg=dynamic_lookup");
    } else {
        napi_build::setup();
    }
}
