# `@next/swc`

This package is responsible for swc compilation customized for next.js

### Development

Run tests

```sh
cargo test

# Update snapshots and fixtures for tests
UPDATE=1 cargo test
```

Format code before submitting code

```
cargo fmt
```

Build the binary to integrate with next.js

```
pnpm build-native
```

Build wasm bindings to integrate with next.js

```
pnpm build-wasm
```

### Native release builds

For a Linux GNU release artifact, use the same builder image and sysroots as CI. On the corresponding host architecture, run from the repository root:

```sh
node scripts/docker-native-build.js --host-target x86_64-unknown-linux-gnu
# Or, on arm64:
node scripts/docker-native-build.js --host-target aarch64-unknown-linux-gnu
```

For a macOS arm64 release artifact, install the workspace dependencies and use the pinned Rust toolchain with the macOS SDK available (Xcode command-line tools). From the repository root:

```sh
pnpm install --frozen-lockfile
LLVM_ROOT="$HOME/.cache/next-native-llvm/18.1.8"
scripts/install-native-llvm.sh "$LLVM_ROOT"
LLVM_BIN_DIR="$LLVM_ROOT/bin" pnpm --filter @next/swc run build-native-release --target aarch64-apple-darwin
```

The release task selects the checked-in Cargo overlay, configures the pinned C compiler, verifies native bitcode and writes the addon to `packages/next-swc/native/`. Its default Cargo output directory, `target/native-lto`, keeps LTO intermediates separate from ordinary builds. Apple Silicon defaults to the macOS 11.0 deployment target. The Linux Docker script supplies the platform-specific linker settings and strips the output. The task enables cross-language ThinLTO only for Linux GNU x86_64/arm64 and macOS arm64; plain `cargo build --release`, other targets and `--quick` Docker builds do not select the overlay.

### napi bindings feature matrix

Due to platform differences napi bindings selectively enables supported features.
See below tables for the currently enabled features.

| arch\platform | Linux(gnu) | Linux(musl) | Darwin    | Windows   |
| ------------- | ---------- | ----------- | --------- | --------- |
| x64           | a,b,d,e,f  | a,b,d,e,f   | a,b,d,e,f | a,b,d,e,f |
| aarch64       | a,d,e,f    | a,d,e,f     | a,b,d,e,f | a,b,c,e   |

- a: `turbo_tasks_malloc`
- b: `turbo_tasks_malloc_custom_allocator`
- c: `native-tls` (via `turbo-tasks-fetch`)
- d: `rustls-tls` (via `turbo-tasks-fetch`)
- e: `image-extended` (webp)
- f: `plugin`

### Package hierarchies

`@next/swc` consist of multiple rust packages to enable features. See below for the high level hierarchies.

```mermaid
flowchart TD
    C(next-custom-transforms) --> A(napi)
    C(next-custom-transforms) --> B(wasm)
    D(next-core) --> A(napi)
    E(next-build) --> A(napi)
    F(next-api) --> A(napi)
    C(next-custom-transforms) --> D
    D(next-core) --> F(next-api)
    D(next-core) --> E(next-build)
```

- `next-custom-transforms`: provides next-swc specific SWC transform visitors. Turbopack, and the plain next-swc bindings (`transform`) use these transforms. Since this is a bottom package can be imported in any place (turbopack / next-swc / wasm), it is important package do not contain specific dependencies. For example, using Turbopack's VC in this package will cause build failures to wasm bindings.
- `next-core`: Implements Turbopack features for the next.js core functionality. This is also the place where Turbopack-specific transform providers (implementing `CustomTransformer`) lives, which wraps swc's transformer in the `next-custom-transforms`.
- `next-api`: Binding interface to the next.js provides a proper next.js functionality using `next-core`.
- `napi` / `wasm`: The actual binding interfaces, napi for the node.js and wasm for the wasm. Note wasm bindings cannot import packages using turbopack's feature.

#### To add new swc transforms

1. Implements a new visitor in `next-custom-transforms`. It is highly encouraged to use `VisitMut` instead of `Fold` for the performance reasons.
2. Implements a new `CustomTransformer` under `crates/next-core/src/next_shared/transforms` to make Turbopack's ecma transform plugin, then adjust corresponding rules in `crates/next-core/src/(next_client|next_server)/context.rs`.
