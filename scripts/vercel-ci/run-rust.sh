#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <command...>" >&2
  exit 1
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
IMAGE="${VERCEL_CI_RUST_IMAGE:-rust:bookworm}"

DOCKER_BIN="docker"
DOCKER_SUBCMD=("run")
if command -v vercel-ci-docker-run >/dev/null 2>&1; then
  DOCKER_BIN="vercel-ci-docker-run"
  DOCKER_SUBCMD=()
fi

ENV_ARGS=(
  --env CI
  --env CARGO_BUILD_WARNINGS
  --env RUST_BACKTRACE
  --env RUSTC_WRAPPER
  --env TURBO_TOKEN
  --env TURBO_TEAM
  --env TURBO_API
  --env NEXT_TELEMETRY_DISABLED
  --env BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA
)

while IFS='=' read -r name _; do
  case "$name" in
    SCCACHE_*) ENV_ARGS+=(--env "$name") ;;
  esac
done < <(env)

exec "$DOCKER_BIN" "${DOCKER_SUBCMD[@]}" \
  --rm --init --user root \
  --volume "$REPO_ROOT:$REPO_ROOT" \
  --workdir "$REPO_ROOT" \
  "${ENV_ARGS[@]}" \
  "$IMAGE" \
  bash -euo pipefail -c '
    export CARGO_BUILD_WARNINGS="${CARGO_BUILD_WARNINGS:-deny}"
    export RUST_BACKTRACE="${RUST_BACKTRACE:-0}"
    export PATH="$HOME/.cargo/bin:$PATH"

    git config --global --add safe.directory "$PWD"

    # Install pinned nightly toolchain from rust-toolchain.toml if not pre-baked.
    rustc --version >/dev/null 2>&1 || rustup show active-toolchain >/dev/null

    if ! command -v node >/dev/null 2>&1; then
      apt-get update -qq
      apt-get install -y -qq --no-install-recommends jq xz-utils clang cmake pkg-config >/dev/null
      ARCH="$(uname -m)"
      case "$ARCH" in
        x86_64) NODE_ARCH=x64 ;;
        aarch64|arm64) NODE_ARCH=arm64 ;;
        *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
      esac
      NODE_VER="$(curl -fsSL https://nodejs.org/dist/index.json | jq -r "[.[] | select(.version | startswith(\"v24.\"))][0].version" | sed "s/^v//")"
      curl -fsSL "https://nodejs.org/dist/v${NODE_VER}/node-v${NODE_VER}-linux-${NODE_ARCH}.tar.xz" \
        | tar -xJ -C /usr/local --strip-components=1
      npm install -g corepack@0.34.7 >/dev/null 2>&1
      corepack enable
    fi

    exec "$@"
  ' -- "$@"
