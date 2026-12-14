# Rust SDK (`nextjs` crate)

- **Owner:** `imranhc0` (fork owner)
- **Tier:** experimental. Human-reviewed before merge: the worker runtime checks a token on a
  loopback listener, so a reviewer must read the authentication and routing code
  (`src/server.rs`, `src/http.rs`) before this lands.
- **Status:** SDK and worker runtime only. Next.js compiles `route.rs` against this crate
  behind `experimental.rustRoutes`.

## What this crate is

The Rust counterpart of the Go SDK in `packages/next/go`: the types a `route.rs` file uses
(`Request`, `Response`, `Handler`) and the worker runtime (`__private::serve`) that runs
those handlers under the same protocol Next.js speaks to a `route.go` worker.

## Boundaries

This crate owns:

- the handler types and their documented behavior: `Request`, `Response`, `Handler`;
- the worker runtime: the HTTP/1.1 server on `127.0.0.1`, the ready line, token and
  `x-matched-path` checks, parameter extraction, method dispatch (HEAD, OPTIONS, 405), panic
  isolation, request limits and stdin-EOF shutdown.

This crate does not own, and must not grow:

- compilation: running `cargo`, caching builds or reporting compiler errors (`turbopack-rust`);
- discovery: finding `route.rs` files or reading their methods;
- configuration: the `experimental.rustRoutes` flag or any Next.js config;
- the Node side of the protocol: `NativeRouteManager` and the proxy that forwards requests.

The wire names (`__NEXT_GO_TOKEN`, `NEXT_GO_READY`, `x-next-internal-go-token`) are shared
with the Go worker on purpose. Renaming them is a change to both workers and the Node side.

## Rules for changes

- **Dependency-free.** `[dependencies]` stays empty: the standard library only, so the crate
  builds offline in well under a second and a user's stable `cargo` can build it. Adding a
  dependency is a design change that needs the owner's approval, not a routine edit.
- **Stable Rust.** No nightly features. `rust-version` in `Cargo.toml` is the oldest
  supported compiler.
- **No `unsafe`.** `#![forbid(unsafe_code)]` is set.
- **Authentication and framing are the risk.** Anything touching the token check, the
  `x-matched-path` check, request parsing or the limits is human-reviewed, and needs a test
  that fails without the change.
- **Parity with Go.** Parameter decoding and the method rules match
  `crates/next-api/src/templates/go_route_handler.go` and `go_route_dispatch.go`. The same
  table of cases is asserted for both.
- **Public surface stays small.** The route API is `Request`, `Response` and `Handler`.
  Everything the generated program needs is in the hidden `__private` module.
