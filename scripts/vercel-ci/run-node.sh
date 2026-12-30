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
  --env NEXT_TEST_SKIP_SHARED_BROWSER
  --env NEXT_JUNIT_TEST_REPORT
  --env NEXT_TURBOPACK_IO_CONCURRENCY
  --env TEST_CONCURRENCY
  --env NEXT_TEST_WORKER_CPUS
  --env TURBO_TASKS_AVAILABLE_PARALLELISM
  --env TURBO_TOKEN
  --env TURBO_TEAM
  --env TURBO_API
  --env BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA
  --env RUST_BACKTRACE
  --env NODE_OPTIONS
  --env GITHUB_STEP_SUMMARY
  --env __NEXT_NODE_NATIVE_TS_LOADER_ENABLED
  --env __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES
  --env VERCEL_CI_NEED_GO
)

VOLUME_ARGS=(--volume "$REPO_ROOT:$REPO_ROOT")
if command -v pnpm >/dev/null 2>&1; then
  HOST_PNPM_STORE="$(pnpm store path 2>/dev/null | tail -n 1 || true)"
  if [[ "$HOST_PNPM_STORE" = /* ]] && [ -d "$HOST_PNPM_STORE" ]; then
    if [[ "$HOST_PNPM_STORE" != "$REPO_ROOT" && "$HOST_PNPM_STORE" != "$REPO_ROOT/"* ]]; then
      VOLUME_ARGS+=(--volume "$HOST_PNPM_STORE:$HOST_PNPM_STORE")
    fi
    ENV_ARGS+=(--env "pnpm_config_store_dir=$HOST_PNPM_STORE")
  fi
fi
HOST_COREPACK_HOME="${COREPACK_HOME:-${XDG_CACHE_HOME:-${HOME:-/root}/.cache}/node/corepack}"
if [[ "$HOST_COREPACK_HOME" = /* ]] && [ -d "$HOST_COREPACK_HOME" ]; then
  if [[ "$HOST_COREPACK_HOME" != "$REPO_ROOT" && "$HOST_COREPACK_HOME" != "$REPO_ROOT/"* ]]; then
    VOLUME_ARGS+=(--volume "$HOST_COREPACK_HOME:$HOST_COREPACK_HOME")
  fi
  ENV_ARGS+=(--env "COREPACK_HOME=$HOST_COREPACK_HOME")
fi

exec "$DOCKER_BIN" "${DOCKER_SUBCMD[@]}" \
  --rm --init --user root \
  "${VOLUME_ARGS[@]}" \
  --workdir "$REPO_ROOT" \
  "${ENV_ARGS[@]}" \
  "node:${NODE_IMAGE_VERSION}-bookworm" \
  bash -euo pipefail -c '
    # Docker sets HOSTNAME to the container ID, which overrides the default
    # `HOSTNAME: "::"` in test/lib/next-test-utils.ts and causes standalone
    # servers to bind to the container bridge IP instead of loopback.
    unset HOSTNAME
    git config --global --add safe.directory "$PWD"
    git config --global user.name "vercel-ci-bot"
    git config --global user.email "infra+ci@vercel.com"
    touch "${GITHUB_STEP_SUMMARY:-/tmp/github-step-summary.md}"

    # test/unit/native-proxy-go/url-parity.test.ts compiles a small Go harness;
    # overlap its download with corepack setup when requested.
    GO_PID=""
    if [ "${VERCEL_CI_NEED_GO:-}" = "1" ] && ! command -v go >/dev/null 2>&1; then
      ARCH="$(uname -m)"
      case "$ARCH" in
        x86_64) GO_ARCH=amd64 ;;
        aarch64|arm64) GO_ARCH=arm64 ;;
        *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
      esac
      (
        curl --retry 3 -fsSL "https://go.dev/dl/go1.24.4.linux-${GO_ARCH}.tar.gz" | tar -xz -C /usr/local
      ) &
      GO_PID=$!
    fi

    # Match CI corepack + pnpm version (0.34.7 supports Node 20 and pnpm 11+).
    npm install -g corepack@0.34.7 >/dev/null 2>&1
    corepack enable
    corepack prepare --activate yarn@1.22.19 >/dev/null 2>&1 || true

    if [ -n "$GO_PID" ]; then
      wait "$GO_PID"
      export PATH="/usr/local/go/bin:$PATH"
    fi

    exec "$@"
  ' -- "$@"
