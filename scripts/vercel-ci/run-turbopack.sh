#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "Usage: $0 <dev|prod> <group>" >&2
  exit 1
fi

MODE="$1"
GROUP="$2"
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

export IS_TURBOPACK_TEST=1
export __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES=true
export RUST_BACKTRACE=1


# Limit Go build parallelism for concurrent native Go route tests, matching
# .github/workflows/build_reusable.yml (limitGoBuildParallelism: true).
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

case "$MODE" in
  dev)
    export NEXT_TEST_MODE=dev
    export TURBOPACK_DEV=1
    # Populate packages/next/dist/docs on demand when this dev shard executes
    # without adding next#build:docs to turbo.json dependsOn, which would
    # invalidate all test shards on docs-only PRs.
    if [ ! -d packages/next/dist/docs ]; then
      pnpm turbo run next#build:docs
    fi
    # Save passed test files while the shard runs, so that a rerun after a
    # failure or timeout only runs the rest. See test/lib/test-checkpoints.js.
    export NEXT_TEST_CHECKPOINTS=1
    export NEXT_TEST_PASSED_FILE="$REPO_ROOT/.vercel-ci-cache/passed-tests.txt"
    exec node run-tests.js \
      --test-pattern '^(test\/(development|e2e))/.*\.test\.(js|jsx|ts|tsx)$' \
      --timings \
      --require-timings \
      -g "$GROUP"
    ;;
  prod)
    export NEXT_TEST_MODE=start
    export TURBOPACK_BUILD=1
    # Pre-compile Go stdlib packages once before concurrent native Go route
    # tests run, matching goBuildCacheTestMode: start on GHA (skip if already
    # pre-warmed in parallel during run-chromium-ubuntu.sh).
    if [ -z "${GOCACHE:-}" ] || [ ! -d "${GOCACHE}" ]; then
      GOCACHE_DIR="${RUNNER_TEMP:-/tmp}/go-build-native-routes"
      mkdir -p "$GOCACHE_DIR"
      if GITHUB_WORKSPACE="$REPO_ROOT" bash .github/actions/warm-go-build-cache/warm.sh "$GOCACHE_DIR"; then
        export GOCACHE="$GOCACHE_DIR"
      else
        echo "Warning: Go build cache warm-up failed; continuing without pre-warmed GOCACHE" >&2
      fi
    fi
    exec node run-tests.js \
      --timings \
      --require-timings \
      -g "$GROUP" \
      --type production
    ;;
  *)
    echo "Unknown turbopack mode: $MODE (expected dev or prod)" >&2
    exit 1
    ;;
esac
