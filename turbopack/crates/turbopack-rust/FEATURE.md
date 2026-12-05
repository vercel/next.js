# turbopack-rust

Compiles a generated cargo crate into one executable inside Turbo Tasks and tracks the user
sources it was built from. See [README.md](README.md) for the integration contract.

- **Owner:** `imranhc0` (fork owner)
- **Tier:** experimental. Human-reviewed before merge: the crate starts subprocesses, so the environment they
  receive is an allowlist and no other variable (credentials included) reaches cargo or the
  build scripts it runs.
- **Boundaries:**
  - A bundler-level primitive: generated crate files and a toolchain in, executable bytes and a
    list of tracked inputs out. It knows nothing about the framework that supplies them.
  - Builds are offline, for the host target, in cargo's dev or release profile as the caller
    chooses. The profile adds no tuning: cargo's defaults apply.
  - It writes only inside the caller's `crate_dir`. Source files are read, never written.
  - Not here: caching across restarts, a session pool, registry tracking, cross-compilation.
    See README.md.
