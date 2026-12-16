#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <suite> [arg]" >&2
  exit 1
fi

SUITE="$1"
ARG="${2:-}"
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# Shared CI defaults matching .github/workflows/build_reusable.yml.
export CI="${CI:-true}"
export NEXT_TELEMETRY_DISABLED=1
export NEXT_TEST_JOB=1
export NEXT_TEST_PREFER_OFFLINE=1
export NEXT_JUNIT_TEST_REPORT=true
export NEXT_TURBOPACK_IO_CONCURRENCY=64
export TEST_CONCURRENCY="${TEST_CONCURRENCY:-8}"
export TURBO_TASKS_AVAILABLE_PARALLELISM="${TURBO_TASKS_AVAILABLE_PARALLELISM:-4}"
export BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA=1
export DD_ENV=ci

# Because packages/next#build sets cache:false and assembles cached sub-builds
# (build:code, build:docs, build:devtools, @next/bundle-analyzer-ui#build), ensure
# packages/next/dist is assembled inside isolated task containers.
assemble_next_if_needed() {
  if [ -f packages/next/.next-build/code.json ] \
    && [ -f packages/next/.next-build/docs.json ] \
    && [ -f packages/next/.next-build/devtools.json ] \
    && [ -f packages/next/dist/bin/next ] \
    && [ ! -d packages/next/dist/compiled/next-devtools ]; then
    (cd packages/next && TURBO_HASH="${TURBO_HASH:-vercel-ci}" node taskfile-release.js)
  fi
}

# Ensure test-timings.json exists for --require-timings shards across isolated containers.
ensure_test_timings() {
  if [ ! -f test-timings.json ]; then
    node run-tests.js --timings --write-timings -g 1/1 || true
  fi
  if [ ! -f test-timings.json ]; then
    echo "No timings fetched, creating empty timings file"
    echo '{}' > test-timings.json
  fi
}

case "$SUITE" in
  lint)
    assemble_next_if_needed
    export NODE_OPTIONS="--max-old-space-size=8192"
    pnpm lint-no-typescript
    pnpm check-examples
    pnpm validate-externals-doc
    pnpm validate-review-owners
    pnpm generate-browser-variant-aliases
    pnpm --dir .github/actions/pr-stack-ci-gate install --frozen-lockfile --ignore-scripts
    pnpm --dir .github/actions/pr-stack-ci-gate types
    pnpm --dir .github/actions/pr-stack-ci-gate build
    pnpm --dir .github/actions/pr-stack-ci-gate test
    git diff --exit-code
    ;;

  validate-bundled-docs)
    pnpm --filter next exec taskr copy_docs
    node test/unit/bundled-docs-check-links.mjs packages/next/dist/docs
    NEXT_TEST_BUNDLED_DOCS_DIR="$REPO_ROOT/packages/next/dist/docs" \
      pnpm exec jest --config='{"rootDir":"test/unit","transform":{}}' --runInBand \
        --runTestsByPath test/unit/bundled-docs-markdown.test.js test/unit/bundled-docs-links.test.js
    ;;

  validate-docs-links)
    exec node ./.github/actions/validate-docs-links/dist/index.js
    ;;

  types-and-precompiled)
    assemble_next_if_needed
    pnpm exec run-p check-compiler-fixtures types:test-lib
    exec pnpm check-precompiled
    ;;

  build-native)
    VERCEL_CI_NEED_NAPI=1 VERCEL_CI_ENABLE_SCCACHE=1 \
      exec bash scripts/vercel-ci/run-rust.sh \
        pnpm --filter @next/swc build-native-release-with-assertions -- --target x86_64-unknown-linux-gnu
    ;;

  rust-check-clippy)
    VERCEL_CI_ENABLE_SCCACHE=1 \
      exec bash scripts/vercel-ci/run-rust.sh pnpm --filter @next/swc rust-check-clippy
    ;;

  rust-check-doc)
    VERCEL_CI_ENABLE_SCCACHE=1 \
      exec bash scripts/vercel-ci/run-rust.sh pnpm --filter @next/swc rust-check-doc
    ;;

  rust-check-fmt)
    exec bash scripts/vercel-ci/run-rust.sh pnpm --filter @next/swc rust-check-fmt
    ;;

  rust-check-napi)
    VERCEL_CI_ENABLE_SCCACHE=1 \
      exec bash scripts/vercel-ci/run-rust.sh pnpm --filter @next/swc rust-check-napi
    ;;

  rustdoc-check)
    VERCEL_CI_ENABLE_SCCACHE=1 \
      exec bash scripts/vercel-ci/run-rust.sh ./scripts/check-rustdoc.sh
    ;;

  cargo-unit)
    VERCEL_CI_NEED_NEXTEST=1 VERCEL_CI_NEED_GO=1 VERCEL_CI_ENABLE_SCCACHE=1 \
      exec bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
        (cd turbopack/crates/turbopack-tracing/tests/node-file-trace && CFLAGS=-std=gnu17 pnpm install --recursive)
        pnpm --filter @next/swc test-cargo-unit-ci
      '
    ;;

  cargo-unit-miri)
    VERCEL_CI_NEED_NEXTEST=1 VERCEL_CI_NEED_GO=1 \
      exec bash scripts/vercel-ci/run-rust.sh pnpm --filter @next/swc test-cargo-unit-miri
    ;;

  turbopack-nft)
    VERCEL_CI_NEED_NAPI=1 VERCEL_CI_ENABLE_SCCACHE=1 \
      exec bash scripts/vercel-ci/run-rust.sh pnpm --filter @turbopack/nft test:unit
    ;;

  cargo-benches)
    VERCEL_CI_ENABLE_SCCACHE=1 \
      exec bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
        export TURBOPACK_BENCH_COUNTS=100
        export TURBOPACK_BENCH_PROGRESS=1
        (cd turbopack/benchmark-apps && pnpm install)
        cargo test --benches --workspace --profile=release-with-assertions --no-fail-fast --exclude turbopack-bench --exclude next-napi-bindings --no-run
        cargo test --benches --workspace --profile=release-with-assertions --no-fail-fast --exclude turbopack-bench --exclude next-napi-bindings
      '
    ;;

  swc-wasm)
    assemble_next_if_needed
    VERCEL_CI_NEED_WASM_PACK=1 VERCEL_CI_ENABLE_SCCACHE=1 \
      bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
        rustup target add wasm32-unknown-unknown
        pnpm --filter @next/swc build-wasm -- --target nodejs
      '
    export NEXT_TEST_MODE=start
    export NEXT_TEST_WASM=true
    export IS_WEBPACK_TEST=1
    exec bash scripts/vercel-ci/run-playwright.sh node run-tests.js \
      test/production/pages-dir/production/test/index.test.ts \
      test/production/pages-dir/production/test/navigation.test.ts \
      test/e2e/streaming-ssr/index.test.ts
    ;;

  swc-wasi)
    VERCEL_CI_ENABLE_SCCACHE=1 \
      exec bash scripts/vercel-ci/run-rust.sh bash -euo pipefail -c '
        source scripts/setup-wasi-env.sh
        cargo build -p next-napi-bindings --target wasm32-wasip1-threads
        export CARGO_TARGET_WASM32_WASIP1_THREADS_RUNNER="node $PWD/scripts/wasi-test-host/run.mjs"
        cargo test \
          -p turbo-rcstr \
          -p turbo-tasks \
          -p turbo-tasks-backend \
          --lib \
          --target wasm32-wasip1-threads
      '
    ;;

  unit)
    assemble_next_if_needed
    case "$ARG" in
      24)
        git config --global user.name "vercel-ci-bot" || true
        git config --global user.email "infra+ci@vercel.com" || true
        exec node run-tests.js --type unit
        ;;
      20)
        exec bash scripts/vercel-ci/run-node.sh 20.19 node run-tests.js --type unit
        ;;
      22)
        exec bash scripts/vercel-ci/run-node.sh 22 node run-tests.js --type unit
        ;;
      *)
        echo "Unsupported Node version for unit tests: $ARG" >&2
        exit 1
        ;;
    esac
    ;;

  next-config-ts-native-ts)
    assemble_next_if_needed
    export __NEXT_NODE_NATIVE_TS_LOADER_ENABLED=true
    export __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES=true
    export NODE_OPTIONS=--experimental-transform-types
    export VERCEL_CI_NODE_VERSION="$ARG"
    exec bash scripts/vercel-ci/run-playwright.sh bash -euo pipefail -c \
      'exec node scripts/run-native-ts-config-tests.mjs test/e2e/app-dir/next-config-ts-native-{ts,mts}/**/*.test.ts'
    ;;

  turbopack-dev)
    assemble_next_if_needed
    ensure_test_timings
    export IS_TURBOPACK_TEST=1
    export TURBOPACK_DEV=1
    export NEXT_TEST_MODE=dev
    export __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES=true
    export RUST_BACKTRACE=1
    exec bash scripts/vercel-ci/run-playwright.sh node run-tests.js \
      --test-pattern '^(test\/(development|e2e))/.*\.test\.(js|jsx|ts|tsx)$' \
      --timings \
      --require-timings \
      -g "$ARG" \
      --concurrency 10
    ;;

  turbopack-prod)
    assemble_next_if_needed
    ensure_test_timings
    export IS_TURBOPACK_TEST=1
    export TURBOPACK_BUILD=1
    export NEXT_TEST_MODE=start
    export __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES=true
    export RUST_BACKTRACE=1
    export VERCEL_CI_NEED_GO=1
    exec bash scripts/vercel-ci/run-playwright.sh node run-tests.js \
      --timings \
      --require-timings \
      -g "$ARG" \
      --type production \
      --concurrency 10
    ;;

  webpack-dev)
    assemble_next_if_needed
    ensure_test_timings
    export IS_WEBPACK_TEST=1
    export NEXT_TEST_MODE=dev
    export __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES=true
    exec bash scripts/vercel-ci/run-playwright.sh node run-tests.js \
      --timings \
      --require-timings \
      -g "$ARG" \
      --type development \
      --concurrency 10
    ;;

  webpack-prod)
    assemble_next_if_needed
    ensure_test_timings
    export IS_WEBPACK_TEST=1
    export NEXT_TEST_MODE=start
    export __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES=true
    exec bash scripts/vercel-ci/run-playwright.sh node run-tests.js \
      --timings \
      --require-timings \
      -g "$ARG" \
      --type production \
      --concurrency 10
    ;;

  firefox-safari)
    assemble_next_if_needed
    export TEST_CONCURRENCY=1
    export IS_TURBOPACK_TEST=1
    exec bash scripts/vercel-ci/run-playwright.sh bash -euo pipefail -c '
      TURBOPACK_BUILD=1 NEXT_TEST_MODE=start BROWSER_NAME=firefox node run-tests.js \
        test/production/pages-dir/production/test/index.test.ts \
        test/production/pages-dir/production/test/navigation.test.ts \
        test/production/chunk-load-failure/chunk-load-failure.test.ts

      TURBOPACK_DEV=1 NEXT_TEST_MODE=dev BROWSER_NAME=firefox node run-tests.js \
        test/e2e/app-dir/scss/hmr-module/hmr-module.test.ts \
        test/e2e/app-dir/bfcache-regression/bfcache-regression.test.ts

      TURBOPACK_DEV=1 NEXT_TEST_MODE=dev BROWSER_NAME=safari node run-tests.js \
        test/e2e/app-dir/scss/hmr-module/hmr-module.test.ts \
        test/e2e/app-dir/bfcache-regression/bfcache-regression.test.ts

      TURBOPACK_BUILD=1 NEXT_TEST_MODE=start BROWSER_NAME=safari node run-tests.js \
        test/production/pages-dir/production/test/index.test.ts \
        test/production/pages-dir/production/test/navigation.test.ts \
        test/production/chunk-load-failure/chunk-load-failure.test.ts \
        test/e2e/basepath/basepath.test.ts \
        test/e2e/basepath/error-pages.test.ts

      TURBOPACK_BUILD=1 NEXT_TEST_MODE=start BROWSER_NAME=safari DEVICE_NAME="iPhone XR" exec node run-tests.js \
        test/production/prerender-prefetch/index.test.ts
    '
    ;;

  cache-components-dev)
    assemble_next_if_needed
    ensure_test_timings
    export __NEXT_CACHE_COMPONENTS=true
    export __NEXT_EXPERIMENTAL_SERVER_COMPONENTS_HMR_CANCELLATION=true
    export NEXT_EXTERNAL_TESTS_FILTERS="test/cache-components-tests-manifest.json"
    export NEXT_TEST_MODE=dev
    export IS_TURBOPACK_TEST=1
    export TURBOPACK_DEV=1
    exec bash scripts/vercel-ci/run-playwright.sh node run-tests.js \
      --timings \
      --require-timings \
      -g "$ARG" \
      --type development
    ;;

  cache-components-prod)
    assemble_next_if_needed
    ensure_test_timings
    export __NEXT_CACHE_COMPONENTS=true
    export __NEXT_EXPERIMENTAL_SERVER_COMPONENTS_HMR_CANCELLATION=true
    export NEXT_EXTERNAL_TESTS_FILTERS="test/cache-components-tests-manifest.json"
    export NEXT_TEST_MODE=start
    export IS_TURBOPACK_TEST=1
    export TURBOPACK_BUILD=1
    exec bash scripts/vercel-ci/run-playwright.sh node run-tests.js \
      --timings \
      --require-timings \
      -g "$ARG" \
      --type production
    ;;

  switchyard-prod)
    assemble_next_if_needed
    export VERCEL_CI_NEED_GO=1
    exec bash scripts/vercel-ci/run-playwright.sh bash -euo pipefail -c '
      GROUP="$1"
      go build -C packages/next/src/server/switchyard -trimpath -o /tmp/switchyard .
      export __NEXT_EXPERIMENTAL_SWITCHYARD_BINARY=/tmp/switchyard
      export __NEXT_EXPERIMENTAL_SWITCHYARD=1

      if [ "$GROUP" = "1/2" ]; then
        go -C packages/next/src/server/switchyard test ./...
      fi

      node scripts/test-routing.mjs --mode=start -g "$GROUP"

      if [ "$GROUP" = "1/2" ]; then
        NEXT_TEST_MODE=start IS_TURBOPACK_TEST=1 TURBOPACK_BUILD=1 \
          node run-tests.js \
            test/production/app-dir/switchyard/switchyard.test.ts \
            test/production/app-dir/switchyard/switchyard-process.test.ts \
            test/production/app-dir/switchyard/switchyard-standalone.test.ts
        NEXT_TEST_MODE=start IS_WEBPACK_TEST=1 IS_TURBOPACK_TEST= TURBOPACK_BUILD= \
          node run-tests.js \
            test/production/app-dir/switchyard/switchyard-standalone.test.ts
      else
        NEXT_TEST_MODE=start IS_TURBOPACK_TEST=1 TURBOPACK_BUILD=1 \
          node run-tests.js \
            test/production/app-dir/switchyard-go/switchyard-go.test.ts \
            test/production/app-dir/switchyard-go/switchyard-go-direct.test.ts \
            test/e2e/app-dir/native-route-go/native-route-go-adapter.test.ts \
            test/e2e/app-dir/native-route-go/native-route-go-adapter-standalone.test.ts \
            test/e2e/app-dir/native-route-go/native-route-go-adapter-validation.test.ts \
            test/e2e/app-dir/native-route-go/native-route-go-adapter-validation-dynamic-segments.test.ts \
            test/e2e/app-dir/native-route-go/native-route-go-adapter-validation-percent-decoding.test.ts \
            test/e2e/app-dir/native-route-go/native-route-go-adapter-validation-utf8.test.ts \
            test/e2e/app-dir/native-route-go/native-route-go-compiler-build.test.ts \
            test/e2e/app-dir/native-route-go/native-route-go-diagnostics.test.ts \
            test/e2e/app-dir/native-route-go/native-route-go-lifecycle.test.ts \
            test/e2e/app-dir/native-route-go/native-route-go.test.ts \
            test/e2e/app-dir/native-route-go/native-route-go-base-path.test.ts
      fi
    ' -- "$ARG"
    ;;

  *)
    echo "Unknown Vercel CI suite: $SUITE" >&2
    exit 1
    ;;
esac
