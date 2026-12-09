# Native Go route verification

On Vercel, the deploy tests run with the adapter builder, which provisions Go.
They verify method dispatch, automatic and explicit `HEAD` and `OPTIONS`,
parameter decoding, and dynamic rewrites that preserve the original request URL.
The merged `Vary` header test and cases that change the server configuration
and restart it still run only locally.

The main suite verifies public HTTP behavior in dev and start modes. Its start-mode
adapter test copies each emitted executable and its assets into an isolated
function directory, starts it without Next.js or Go, and exercises methods,
streaming, original URLs, and parameters from rewritten destinations.
The executables target the build host, so those checks run in start mode.

The standalone-output test builds with runtime-only Go initialization configuration
unset, then supplies it when starting the packaged server. This verifies that
production builds compile route packages without running their initialization.

`matched-path-cases.json` is shared by build validation and executable selection:
the accepted IDs must build through Rust and select their own Go handlers, while
ambiguous IDs must fail adapter builds. It includes `/index`, dynamic segments,
backslashes, percent escapes and UTF-8 header bytes.

The private-header case deliberately bypasses router-server's header filtering to
test the Go proxy's own filtering. Hosted ingress removes those headers before
Next.js sees them, so it cannot expose this inner boundary in isolation. The
ordinary HTTP case also checks that forged headers cannot change the routed
handler with all filtering enabled.

The `src/app` suite also moves local source directories and starts a local server.
The diagnostics suite mutates module boundaries and route directories, then runs
multiple local build commands against the same fixture. It verifies CLI
diagnostics in addition to the adapter HTTP contract above.
