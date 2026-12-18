#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "Usage: $0 <node-version> <command...>" >&2
  exit 1
fi

NODE_IMAGE_VERSION="$1"
shift

REPO_ROOT="$(git rev-parse --show-toplevel)"
DOCKER_BIN="docker"
DOCKER_SUBCMD=("run")
if command -v vercel-ci-docker-run >/dev/null 2>&1; then
  DOCKER_BIN="vercel-ci-docker-run"
  DOCKER_SUBCMD=()
fi

ENV_ARGS=(
  --env CI
  --env NEXT_TELEMETRY_DISABLED
  --env NEXT_TEST_JOB
  --env NEXT_TEST_PREFER_OFFLINE
  --env NEXT_JUNIT_TEST_REPORT
  --env NEXT_TURBOPACK_IO_CONCURRENCY
  --env TEST_CONCURRENCY
  --env TURBO_TASKS_AVAILABLE_PARALLELISM
  --env BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA
  --env RUST_BACKTRACE
  --env NODE_OPTIONS
  --env __NEXT_NODE_NATIVE_TS_LOADER_ENABLED
  --env __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES
)

exec "$DOCKER_BIN" "${DOCKER_SUBCMD[@]}" \
  --rm --init --user root \
  --volume "$REPO_ROOT:$REPO_ROOT" \
  --workdir "$REPO_ROOT" \
  "${ENV_ARGS[@]}" \
  "node:${NODE_IMAGE_VERSION}-bookworm" \
  bash -euo pipefail -c '
    git config --global --add safe.directory "$PWD"
    git config --global user.name "vercel-ci-bot"
    git config --global user.email "infra+ci@vercel.com"

    # Match CI corepack + pnpm version (0.34.7 supports Node 20 and pnpm 11+).
    npm install -g corepack@0.34.7 >/dev/null 2>&1
    corepack enable
    corepack prepare --activate yarn@1.22.19 >/dev/null 2>&1 || true

    exec "$@"
  ' -- "$@"
