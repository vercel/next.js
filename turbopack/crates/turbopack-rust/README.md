# Native Rust crate compilation

`turbopack-rust` turns a generated cargo crate into one native executable. The caller
supplies the crate's files and a toolchain; cargo owns dependency resolution and compilation.
Turbopack tracks the user sources cargo reports and validates them around the compiler run,
so editing one invalidates the build.

## Integration contract

The public API is in [src/lib.rs](src/lib.rs).

1. Create a `CargoBuildContext` with `CargoBuildContext::host`, passing the cargo executable
   (or `None` for `cargo` on `PATH`). It probes `cargo -V` and `rustc -vV` once and keeps an
   allowlisted environment. Reuse the context throughout the session: the toolchain is part of
   task identity, so a different toolchain re-keys every build.
2. Pass `cargo_bundle` the project root as a `FileSystemPath` on a disk filesystem rooted at a
   canonical path, plus:
   - `sources`: the user files the crate is known to include, such as the ones a `#[path]`
     attribute names. They are tracked before cargo runs, so a build that fails early still
     re-runs once the file is fixed.
   - `crate_dir`: an absolute directory for the generated crate and cargo's `target`
     directory. The caller owns it and keeps it out of source tracking.
   - `generated`: crate-relative paths (`Cargo.toml`, `src/main.rs`) mapped to their text.
   - `bin_name`: the binary to build.
   - `profile`: `CargoProfile::Dev` for a fast, unoptimised build, or `CargoProfile::Release`
     for an optimised one. Both can build the same `crate_dir`, because cargo keeps each
     profile's output in its own directory below `target`.
3. Use `read_with_validated_inputs` at the publication boundary. Supply a strongly consistent
   read and an accessor for its `CargoBundleResult`. It checks the live inputs, invalidates a
   stale build and reads again. Run it outside memoized tasks when accepting cached output for
   a new request.
4. Before writing output, check `is_input(output_path)` so output never overwrites a tracked
   source.
5. Cancel the context with `cancel()` when stopping. A cancelled context cannot be reused.

`cargo_bundle` takes the context itself, so it is a transient task and only transient tasks
can call it (a CLI, a test). A consumer inside the persistent project graph, such as an
endpoint, cannot. It passes a `CargoBuildSession` to `cargo_bundle_in_session` instead:
`CargoBuildSession::persistent(scope, &probed)` is a resident value whose identity is only the
toolchain and the owner's scope. Retain the returned session's own `context` for `cancel()`,
not the one probed. Create the session from a session-dependent task, so a build restored from
an earlier process is never trusted without validating its inputs.

`CargoBuildOutcome` separates compiler results from transient invalidation and shutdown:

| Outcome           | Consumer action                                                            |
| ----------------- | -------------------------------------------------------------------------- |
| `Success(file)`   | Read the executable's `FileContent`, including its executable permissions. |
| `Failed(message)` | Report the diagnostics; watch consumers can retain their previous output.  |
| `Retry`           | Handled by `read_with_validated_inputs`; discard the previous attempt.     |
| `Cancelled`       | Stop consuming results from this session.                                  |

A compile error is a `Failed` outcome, never an `Err`. Its message is the compiler's rendered
diagnostics, so paths point at the user's real files. Errors that are not diagnostics (a bad
manifest, a dependency that cannot be resolved offline, a failing build script) carry cargo's
own text. `Err` is for task and filesystem failures.

The generated manifest should contain an empty `[workspace]` table, so cargo does not look for
an enclosing workspace when `crate_dir` lies inside a user project, and path dependencies on
anything the crate needs. User sources enter the crate with `#[path = "/abs/file.rs"] mod m;`.

## How it works

- **Generated files:** written into `crate_dir` only when their text differs, so cargo's
  modification-time fingerprints stay stable and rebuilds are incremental. Files a previous
  run wrote that left the map are removed.
- **Build:** `cargo build --offline --message-format=json --bin <name>`, plus `--release` for
  `CargoProfile::Release`, with `CARGO_TARGET_DIR` set to `<crate_dir>/target` and an emptied
  environment that only gets `PATH`, `HOME`, `CARGO_HOME`, `RUSTUP_HOME`, `RUSTUP_TOOLCHAIN` and
  the platform temporary directory variables. Under rustup the probed toolchain is pinned, so
  builds use what was probed whatever directory the crate is in. The profile is an argument of
  the build, so it is part of the task's identity: a dev build and a release build of the same
  crate never answer for each other.
- **Inputs:** after the build, cargo's dep-info for the binary lists every source rustc read.
  Each listed file under the project root becomes an input, with the listing of its directory,
  so a new sibling invalidates too. So does the manifest of every package cargo reported.
  Files under `crate_dir` are generated and files outside the root are not tracked.
- **Validation:** known inputs are stamped before cargo runs; files discovered afterwards must
  be older than the run. Stamps are compared again after cargo and at publication. A change in
  between yields `Retry`.

Validation is best effort against concurrent writers: it does not lock sources or provide a
transactional snapshot.

## Operational assumptions

- The toolchain and its environment are immutable session inputs.
- At most two cargo builds run at once, across all contexts. A command running longer than
  180 seconds emits a warning and keeps running. Cancellation terminates cargo's process tree.
- Cargo runs offline. Only path dependencies are covered by tests.

## Not in this version

- Persistent caching of executables across process restarts.
- A session pool for several toolchains or targets.
- Tracking of the cargo registry or `CARGO_HOME`, and of files a dependency's build script
  declares with `rerun-if-changed`.
- Cross-compilation. Builds target the host.
- Warnings from successful builds.
- Windows: process-tree handling is carried over from `turbopack-go` and has not been run.
- Source symlinks: a symlinked source is tracked under its resolved path, and not at all when
  that lies outside the project root.

## Contributor verification

Run from the repository root with a Rust toolchain on `PATH`:

```sh
cargo test -p turbopack-rust
```

Use `TURBOPACK_CARGO=/path/to/cargo` to select another installed toolchain. The live tests are
in [tests/live.rs](tests/live.rs); they build a fixture crate, run the produced binaries and
cancel a running build. `perf_cold_build_and_rebuild_after_edit` prints the wall time of a cold
build and a rebuild after an edit, and fails above 3 s and 1 s.
