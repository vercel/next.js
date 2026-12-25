#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <1/2|2/2>" >&2
  exit 1
fi

GROUP="$1"
SWITCHYARD_BIN="${RUNNER_TEMP:-/tmp}/switchyard"

# These tests run against a source build, not the published npm packages.
# -race compiles in Go's race detector, which reports two goroutines that touch
# the same memory without a lock. It only sees code that runs, so the binary
# under the suites below is built with it.
go build -C packages/next/src/server/switchyard -race -trimpath -o "$SWITCHYARD_BIN" ./bootstrap
# The detector logs a race and carries on unless told otherwise. This makes
# Switchyard exit (status 66) on the first one. Node then exits too and the
# running test fails, except during shutdown: Node ignores Switchyard's exit
# once it is closing, so a race there only shows in the job log.
export GORACE="halt_on_error=1"
export __NEXT_EXPERIMENTAL_SWITCHYARD_BINARY="$SWITCHYARD_BIN"
export __NEXT_EXPERIMENTAL_SWITCHYARD=1

if [ "$GROUP" = "1/2" ]; then
  # The passed-test cache keys by mode and file, not bundler. A webpack
  # pass must not skip the same standalone test under Turbopack below.
  NEXT_TEST_MODE=start IS_WEBPACK_TEST=1 NEXT_TEST_SKIP_RESULT_CACHE=1 \
    node run-tests.js \
      test/production/app-dir/switchyard/switchyard-standalone.test.ts

  # Run Switchyard's own unit tests (request targets and headers byte for
  # byte, timeouts, shutdown) once before the routing tests, under the race
  # detector.
  go -C packages/next/src/server/switchyard test -race ./...

  # Lint rules from packages/next/src/server/switchyard/.golangci.yml. This
  # golangci-lint needs a newer Go than the one this job installs. Go fetches
  # it for this command only.
  go -C packages/next/src/server/switchyard run \
    github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.15.0 run
fi

node scripts/test-routing.mjs --mode=start -g "$GROUP"

if [ "$GROUP" = "1/2" ]; then
  NEXT_TEST_MODE=start IS_TURBOPACK_TEST=1 TURBOPACK_BUILD=1 \
    exec node run-tests.js \
      test/production/app-dir/switchyard/switchyard.test.ts \
      test/production/app-dir/switchyard/switchyard-process.test.ts \
      test/production/app-dir/switchyard/switchyard-standalone.test.ts
else
  # Limit Go build parallelism for concurrent native Go route tests, matching
  # scripts/vercel-ci/run-turbopack.sh and .github/workflows/build_reusable.yml.
  if [ -z "${TURBOPACK_GO:-}" ] && [ "$(nproc)" -gt 4 ]; then
    GO_BIN="$(command -v go || true)"
    if [ -n "$GO_BIN" ]; then
      GO_WRAPPER="${RUNNER_TEMP:-/tmp}/go-for-tests"
      cat > "$GO_WRAPPER" <<EOF
#!/bin/sh
export GOMAXPROCS=4
exec "$GO_BIN" "\$@"
EOF
      chmod 755 "$GO_WRAPPER"
      export TURBOPACK_GO="$GO_WRAPPER"
    fi
  fi

  # Pre-compile Go stdlib packages once before concurrent native Go route tests
  # run so parallel builds do not all compile the stdlib from a cold cache.
  REPO_ROOT="$(git rev-parse --show-toplevel)"
  GOCACHE_DIR="${RUNNER_TEMP:-/tmp}/go-build-native-routes"
  mkdir -p "$GOCACHE_DIR"
  if GITHUB_WORKSPACE="$REPO_ROOT" bash .github/actions/warm-go-build-cache/warm.sh "$GOCACHE_DIR"; then
    export GOCACHE="$GOCACHE_DIR"
  else
    echo "Warning: Go build cache warm-up failed; continuing without pre-warmed GOCACHE" >&2
  fi

  # route.go requests Switchyard sends to Go workers directly, and the
  # route.go suite, whose proxy.ts and rewrites keep it on Node.
  NEXT_TEST_MODE=start IS_TURBOPACK_TEST=1 TURBOPACK_BUILD=1 \
    exec node run-tests.js \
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
