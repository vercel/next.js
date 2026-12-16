#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <command...>" >&2
  exit 1
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
PW_VERSION="$(node -p 'require("./node_modules/playwright/package.json").version')"
IMAGE="${VERCEL_CI_PLAYWRIGHT_IMAGE:-mcr.microsoft.com/playwright:v${PW_VERSION}-noble}"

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
  --env DD_ENV
  --env DATADOG_API_KEY
  --env KV_REST_API_URL
  --env KV_REST_API_TOKEN
  --env GITHUB_TOKEN
  --env IS_TURBOPACK_TEST
  --env IS_WEBPACK_TEST
  --env TURBOPACK_DEV
  --env TURBOPACK_BUILD
  --env NEXT_TEST_MODE
  --env NEXT_TEST_REACT_VERSION
  --env NEXT_TEST_WASM
  --env NEXT_EXTERNAL_TESTS_FILTERS
  --env __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES
  --env __NEXT_CACHE_COMPONENTS
  --env __NEXT_EXPERIMENTAL_SERVER_COMPONENTS_HMR_CANCELLATION
  --env __NEXT_NODE_NATIVE_TS_LOADER_ENABLED
  --env __NEXT_EXPERIMENTAL_SWITCHYARD
  --env __NEXT_EXPERIMENTAL_SWITCHYARD_BINARY
  --env BROWSER_NAME
  --env DEVICE_NAME
  --env NODE_OPTIONS
  --env VERCEL_CI_NODE_VERSION
  --env VERCEL_CI_NEED_GO
  --env VERCEL_CI_GO_VERSION
)

exec "$DOCKER_BIN" "${DOCKER_SUBCMD[@]}" \
  --rm --init --ipc=host --user root \
  --volume "$REPO_ROOT:$REPO_ROOT" \
  --workdir "$REPO_ROOT" \
  "${ENV_ARGS[@]}" \
  "$IMAGE" \
  bash -euo pipefail -c '
    git config --global --add safe.directory "$PWD"

    if [ -n "${VERCEL_CI_NODE_VERSION:-}" ]; then
      CURRENT_NODE="$(node -v 2>/dev/null || true)"
      case "$CURRENT_NODE" in
        "v${VERCEL_CI_NODE_VERSION}"*) ;;
        *)
          ARCH="$(uname -m)"
          case "$ARCH" in
            x86_64) NODE_ARCH=x64 ;;
            aarch64|arm64) NODE_ARCH=arm64 ;;
            *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
          esac
          NODE_VER="$VERCEL_CI_NODE_VERSION"
          if [[ "$NODE_VER" != *.*.* ]]; then
            NODE_VER="$(curl -fsSL https://nodejs.org/dist/index.json | jq -r "[.[] | select(.version | startswith(\"v${NODE_VER}.\"))][0].version" | sed "s/^v//")"
          fi
          curl -fsSL "https://nodejs.org/dist/v${NODE_VER}/node-v${NODE_VER}-linux-${NODE_ARCH}.tar.xz" \
            | tar -xJ -C /usr/local --strip-components=1
          ;;
      esac
    fi

    if [ "${VERCEL_CI_NEED_GO:-0}" = "1" ] && ! command -v go >/dev/null 2>&1; then
      GO_VER="${VERCEL_CI_GO_VERSION:-1.24.4}"
      ARCH="$(uname -m)"
      case "$ARCH" in
        x86_64) GO_ARCH=amd64 ;;
        aarch64|arm64) GO_ARCH=arm64 ;;
        *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
      esac
      curl -fsSL "https://go.dev/dl/go${GO_VER}.linux-${GO_ARCH}.tar.gz" | tar -xz -C /usr/local
      export PATH="/usr/local/go/bin:$PATH"
    fi

    exec bash scripts/vercel-ci/trust-ci-ca.sh "$@"
  ' -- "$@"
