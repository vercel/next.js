#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "Usage: $0 <unit|next-config-ts-native-ts> <node-version>" >&2
  exit 1
fi

SUITE="$1"
NODE_VER="$2"
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

export CI="${CI:-true}"
export NEXT_TELEMETRY_DISABLED=1
export NEXT_TEST_JOB=1
export NEXT_TEST_PREFER_OFFLINE=1
export NEXT_JUNIT_TEST_REPORT=true
export NEXT_TURBOPACK_IO_CONCURRENCY=64
export TEST_CONCURRENCY="${TEST_CONCURRENCY:-8}"
export TURBO_TASKS_AVAILABLE_PARALLELISM="${TURBO_TASKS_AVAILABLE_PARALLELISM:-4}"
export BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA=1
export RUST_BACKTRACE=0

run_for_node() {
  case "$NODE_VER" in
    24)
      git config --global user.name "vercel-ci-bot" || true
      git config --global user.email "infra+ci@vercel.com" || true
      exec "$@"
      ;;
    20)
      exec bash scripts/vercel-ci/run-node.sh 20.19 "$@"
      ;;
    22)
      exec bash scripts/vercel-ci/run-node.sh 22 "$@"
      ;;
    *)
      echo "Unsupported Node version: $NODE_VER" >&2
      exit 1
      ;;
  esac
}

case "$SUITE" in
  unit)
    run_for_node node run-tests.js --type unit
    ;;
  next-config-ts-native-ts)
    export __NEXT_NODE_NATIVE_TS_LOADER_ENABLED=true
    export __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES=true
    export NODE_OPTIONS=--experimental-transform-types
    run_for_node bash -euo pipefail -c \
      'shopt -s globstar nullglob && exec node scripts/run-native-ts-config-tests.mjs test/e2e/app-dir/next-config-ts-native-{ts,mts}/**/*.test.ts'
    ;;
  *)
    echo "Unknown Vercel CI suite: $SUITE" >&2
    exit 1
    ;;
esac
