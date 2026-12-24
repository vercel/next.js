#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <1/2|2/2>" >&2
  exit 1
fi

GROUP="$1"
SWITCHYARD_BIN="${RUNNER_TEMP:-/tmp}/switchyard"

# These tests run against a source build, not the published npm packages.
go build -C packages/next/src/server/switchyard -trimpath -o "$SWITCHYARD_BIN" ./bootstrap
export __NEXT_EXPERIMENTAL_SWITCHYARD_BINARY="$SWITCHYARD_BIN"
export __NEXT_EXPERIMENTAL_SWITCHYARD=1

if [ "$GROUP" = "1/2" ]; then
  # The passed-test cache keys by mode and file, not bundler. A webpack
  # pass must not skip the same standalone test under Turbopack below.
  NEXT_TEST_MODE=start IS_WEBPACK_TEST=1 NEXT_TEST_SKIP_RESULT_CACHE=1 \
    node run-tests.js \
      test/production/app-dir/switchyard/switchyard-standalone.test.ts

  # Run Switchyard's own unit tests (request targets and headers byte for
  # byte, timeouts, shutdown) once before the routing tests.
  go -C packages/next/src/server/switchyard test ./...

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
