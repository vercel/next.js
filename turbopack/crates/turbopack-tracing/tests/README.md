# turbopack-tracing tests

- `unit.rs`: small tracing fixtures in `node-file-trace/test/unit/`.
- `node-file-trace.rs`: traces each entry in `node-file-trace/integration/`, runs both
  the original and the traced output with `node`, and compares stdout and stderr.

## Running the node-file-trace tests locally

The integration cases `require` real npm packages, many of them old releases with native
addons. Those packages live in a separate pnpm workspace in `node-file-trace/`. It is not part
of the repository root install, so you have to install it yourself first:

```bash
cd turbopack/crates/turbopack-tracing/tests/node-file-trace
pnpm install --frozen-lockfile
cd -
cargo test -p turbopack-tracing --test node-file-trace
```

If `node_modules` is missing, the test harness fails right away and links back here.

### Use the Node.js version CI uses

Use the Node.js version that the `test cargo unit` CI job uses: `NODE_LTS_VERSION` in
`.github/workflows/build_reusable.yml` (currently 20.9.0). Use it for both the install and the
test run, because the harness runs whichever `node` is first on `PATH`.

Many of the fixture packages are pinned to old releases on purpose. The goal is to trace
packages that are packaged in unusual ways, so they can't simply be updated. These releases ship
prebuilt binaries only for older Node.js ABIs. On a newer Node.js (for example 24),
`better-sqlite3`, `canvas` and others fall back to a `node-gyp` source
build. That build usually fails, and the affected cases then fail too.

If you switch Node.js versions, delete `node-file-trace/node_modules` and install again.

### Native build requirements

Even on the CI Node.js version, a few packages always build from source (`oniguruma` and
`unix-dgram`). Most of the others download prebuilt binaries during install. You need:

- `python3`, `make` and a C/C++ compiler (`gcc`/`g++` or `clang`) for `node-gyp`.
- Network access to `registry.npmjs.org`, to `nodejs.org` (`node-gyp` downloads the Node.js
  headers from there), and to `github.com` and its release-asset hosts (prebuilt binaries).

Only x86-64 Linux is fully supported. Some packages have no arm64 prebuilds, which is why the CI
job runs on x86-64, and a few cases are already disabled with `cfg_attr` on other targets.

### Spotting environment failures

When the original and traced outputs differ, the harness also checks the stderr of the
original, untraced input. If it shows one of the following, the failure message keeps the
diff and adds a note that the fixture setup may be incomplete:

- a missing package or module (`Cannot find module`, `Cannot find package`)
- a missing or mismatched native binding (`Could not locate the bindings file`,
  `NODE_MODULE_VERSION`, `ERR_DLOPEN_FAILED`)
- a missing executable that a package downloads during install (`Error: spawn`)

Cases with an `expected_stderr` skip this check. The note is only a hint: a case can still be a
tracing regression, and some cases legitimately print these errors (for example `serialport`
prints `Error: spawn udevadm ENOENT` without `udevadm`) and pass because both outputs match.

If you see the note, check the install log for `install: Failed` lines, fix the environment
and install again, then re-run the case.

Some old packages don't run on newer Node.js at all, even when they installed (for example
`esm` crashes on Node.js 24). When a case fails and the major version of `node` differs from
the repository's `.node-version`, the failure message notes that as a likely cause.
