#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "Usage: $0 <node-version> <command...>" >&2
  exit 1
fi

NODE_VER="$1"
shift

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
  --env NODE_OPTIONS
  --env GITHUB_STEP_SUMMARY
  --env __NEXT_NODE_NATIVE_TS_LOADER_ENABLED
  --env __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES
  --env VERCEL_CI_NEED_GO
  --env "VERCEL_CI_NODE_VERSION=$NODE_VER"
)

exec "$DOCKER_BIN" "${DOCKER_SUBCMD[@]}" \
  --rm --init --ipc=host --user root \
  --volume "$REPO_ROOT:$REPO_ROOT" \
  --workdir "$REPO_ROOT" \
  "${ENV_ARGS[@]}" \
  "$IMAGE" \
  bash -euo pipefail -c '
    # Docker sets HOSTNAME to the container ID, which overrides the default
    # `HOSTNAME: "::"` in test/lib/next-test-utils.ts and causes standalone
    # servers to bind to the container bridge IP instead of loopback.
    unset HOSTNAME
    git config --global --add safe.directory "$PWD"
    touch "${GITHUB_STEP_SUMMARY:-/tmp/github-step-summary.md}"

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
        TARGET_VER="$VERCEL_CI_NODE_VERSION"
        if [[ "$TARGET_VER" != *.*.* ]]; then
          if ! command -v jq >/dev/null 2>&1; then
            apt-get update -qq && apt-get install -y -qq jq >/dev/null
          fi
          TARGET_VER="$(curl -fsSL https://nodejs.org/dist/index.json | jq -r "[.[] | select(.version | startswith(\"v${TARGET_VER}.\"))][0].version" | sed "s/^v//")"
        fi
        curl -fsSL "https://nodejs.org/dist/v${TARGET_VER}/node-v${TARGET_VER}-linux-${NODE_ARCH}.tar.gz" \
          | tar -xz -C /usr/local --strip-components=1
        ;;
    esac

    npm install -g corepack@0.34.7 >/dev/null 2>&1
    corepack enable

    if [ "${VERCEL_CI_NEED_GO:-}" = "1" ] && ! command -v go >/dev/null 2>&1; then
      ARCH="$(uname -m)"
      case "$ARCH" in
        x86_64) GO_ARCH=amd64 ;;
        aarch64|arm64) GO_ARCH=arm64 ;;
        *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
      esac
      curl -fsSL "https://go.dev/dl/go1.24.4.linux-${GO_ARCH}.tar.gz" \
        | tar -xz -C /usr/local
      export PATH="/usr/local/go/bin:$PATH"
    fi

    exec bash scripts/vercel-ci/trust-ci-ca.sh "$@"
  ' -- "$@"
