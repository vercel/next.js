#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <rust-check|rustdoc-check|test-cargo-unit:workspace|test-cargo-unit:turbopack-tests|test-cargo-unit:tracing|test-cargo-unit-miri|test-turbopack-nft|test-bench:workspace|test-bench:turbopack-cli|test-next-napi-bindings-wasi>" >&2
  exit 1
fi

JOB="$1"
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# Note: Vercel CI bootstraps each run with a root `pnpm install` before launching
# tasks, and mounts the bootstrapped checkout into the Docker container. Root
# `pnpm-workspace.yaml` builds no Node-ABI-specific native addons, so workspace
# binaries/deps (`@napi-rs/cli`, `typescript`, `@emnapi/wasi-threads`, and
# `turbopack/crates/turbopack-tests/tests/execution` deps) are already installed
# and compatible across Node versions inside `rust:bookworm`.
export CI="${CI:-true}"
export CARGO_BUILD_WARNINGS="${CARGO_BUILD_WARNINGS:-deny}"
export RUST_BACKTRACE="${RUST_BACKTRACE:-0}"
export NEXT_TELEMETRY_DISABLED=1
export BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA=1

case "$JOB" in
  rust-check)
    exec bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
      pnpm --filter @next/swc run rust-check-fmt
      pnpm --filter @next/swc run rust-check-clippy
      pnpm --filter @next/swc run rust-check-doc
      pnpm --filter @next/swc run rust-check-napi
    '
    ;;
  rustdoc-check)
    exec bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
      ./scripts/check-rustdoc.sh && ./scripts/deploy-turbopack-docs.sh
    '
    ;;
  test-cargo-unit:workspace)
    export VERCEL_CI_NODE_VERSION=20.9.0
    export VERCEL_CI_NEED_GO=1
    export VERCEL_CI_NEED_NEXTEST=1
    exec bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
      cargo nextest run --workspace \
        --exclude next-napi-bindings \
        --exclude turbo-tasks-macros \
        --exclude turbopack-tests \
        --exclude turbopack-tracing \
        --features turbo-tasks-fs/ci \
        --cargo-profile release-with-assertions \
        --no-fail-fast
      exec cargo test --workspace --doc \
        --features turbo-tasks-fs/ci \
        --profile=release-with-assertions \
        --no-fail-fast
    '
    ;;
  test-cargo-unit:turbopack-tests)
    export VERCEL_CI_NODE_VERSION=20.9.0
    export VERCEL_CI_NEED_NEXTEST=1
    exec bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
      exec cargo nextest run -p turbopack-tests \
        --cargo-profile release-with-assertions \
        --no-fail-fast
    '
    ;;
  test-cargo-unit:tracing)
    # Run on x86_64 only: turbopack/crates/turbopack-tracing/tests/node-file-trace
    # pulls in old native dependencies that do not support arm64. Vercel CI images
    # are x86_64 Linux only (no arch tag exists yet); assert it explicitly here.
    if [ "$(uname -m)" != "x86_64" ]; then
      echo "test-cargo-unit:tracing requires x86_64 Linux (found $(uname -m))" >&2
      exit 1
    fi
    export VERCEL_CI_NODE_VERSION=20.9.0
    export VERCEL_CI_NEED_NEXTEST=1
    export VERCEL_CI_NEED_PYTHON=1
    exec bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
      (cd turbopack/crates/turbopack-tracing/tests/node-file-trace && CFLAGS=-std=gnu17 pnpm install --recursive)
      exec cargo nextest run -p turbopack-tracing \
        --cargo-profile release-with-assertions \
        --no-fail-fast
    '
    ;;
  test-cargo-unit-miri)
    export VERCEL_CI_NEED_NEXTEST=1
    export VERCEL_CI_NEED_MIRI=1
    exec bash scripts/vercel-ci/run-rust.sh pnpm --filter @next/swc run test-cargo-unit-miri
    ;;
  test-turbopack-nft)
    export VERCEL_CI_NODE_VERSION=24
    exec bash scripts/vercel-ci/run-rust.sh pnpm --filter @turbopack/nft test:unit
    ;;
  test-bench:workspace)
    export VERCEL_CI_NODE_VERSION=20
    export TURBOPACK_BENCH_COUNTS=100
    export TURBOPACK_BENCH_PROGRESS=1
    exec bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
      cargo test --benches --workspace --profile=release-with-assertions --no-fail-fast --exclude turbopack-bench --exclude next-napi-bindings --exclude turbopack-cli --no-run
      exec cargo test --benches --workspace --profile=release-with-assertions --no-fail-fast --exclude turbopack-bench --exclude next-napi-bindings --exclude turbopack-cli
    '
    ;;
  test-bench:turbopack-cli)
    export VERCEL_CI_NODE_VERSION=20
    export VERCEL_CI_NEED_CHROMIUM=1
    export TURBOPACK_BENCH_COUNTS=100
    export TURBOPACK_BENCH_PROGRESS=1
    exec bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
      (cd turbopack/benchmark-apps && pnpm install)
      cargo test --benches -p turbopack-cli --profile=release-with-assertions --no-fail-fast --no-run
      exec cargo test --benches -p turbopack-cli --profile=release-with-assertions --no-fail-fast
    '
    ;;
  test-next-napi-bindings-wasi)
    exec bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
      # Provisions the wasi-sdk, emnapi and the cross-compilation env. Shared with local
      # builds so the two cannot drift; see contributing/core/building-wasm.md.
      source scripts/setup-wasi-env.sh

      # swc plugin host is gated off for wasm (see turbopack-ecmascript-plugins and
      # next-napi-bindings), so the wasm32 plugin path that does not compile is never built.
      cargo build -p next-napi-bindings --target wasm32-wasip1-threads

      # Run the crates whose tests can execute on wasm using the custom-section Node host.
      export CARGO_TARGET_WASM32_WASIP1_THREADS_RUNNER="node $PWD/scripts/wasi-test-host/run.mjs"
      exec cargo test \
        -p turbo-rcstr \
        -p turbo-tasks \
        -p turbo-tasks-backend \
        --lib \
        --target wasm32-wasip1-threads
    '
    ;;
  *)
    echo "Unknown Vercel CI Rust job: $JOB" >&2
    exit 1
    ;;
esac
