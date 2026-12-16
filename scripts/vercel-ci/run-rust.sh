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
  --env NEXT_TEST_PREFER_OFFLINE
  --env BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA
  --env VERCEL_CI_NEED_NEXTEST
  --env VERCEL_CI_NEED_WASM_PACK
  --env VERCEL_CI_NEED_GO
  --env VERCEL_CI_NEED_NODE
  --env VERCEL_CI_NEED_NAPI
  --env VERCEL_CI_ENABLE_SCCACHE
)

# Forward any SCCACHE_* environment variables set on the host task.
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
    export PATH="/usr/local/go/bin:$HOME/.cargo/bin:$PATH"

    git config --global --add safe.directory "$PWD"
    git config --global user.name "vercel-ci-bot"
    git config --global user.email "infra+ci@vercel.com"

    # Ensure pinned Rust toolchain from rust-toolchain.toml is active.
    if ! rustc --version >/dev/null 2>&1; then
      rustup show active-toolchain >/dev/null
    fi

    if [ "${VERCEL_CI_NEED_NODE:-1}" = "1" ] && ! command -v node >/dev/null 2>&1; then
      apt-get update -qq
      apt-get install -y -qq --no-install-recommends jq xz-utils >/dev/null
      ARCH="$(uname -m)"
      case "$ARCH" in
        x86_64) NODE_ARCH=x64 ;;
        aarch64|arm64) NODE_ARCH=arm64 ;;
        *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
      esac
      NODE_VER="$(curl -fsSL https://nodejs.org/dist/index.json | jq -r "[.[] | select(.version | startswith(\"v24.\"))][0].version" | sed "s/^v//")"
      curl -fsSL "https://nodejs.org/dist/v${NODE_VER}/node-v${NODE_VER}-linux-${NODE_ARCH}.tar.xz" \
        | tar -xJ -C /usr/local --strip-components=1
      npm install -g corepack@0.34.7
      corepack enable
    fi

    if [ "${VERCEL_CI_NEED_NAPI:-0}" = "1" ] && ! command -v napi >/dev/null 2>&1; then
      npm install -g @napi-rs/cli@3.4.1
    fi

    if [ "${VERCEL_CI_NEED_GO:-0}" = "1" ] && ! command -v go >/dev/null 2>&1; then
      ARCH="$(uname -m)"
      case "$ARCH" in
        x86_64) GO_ARCH=amd64 ;;
        aarch64|arm64) GO_ARCH=arm64 ;;
        *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
      esac
      curl -fsSL "https://go.dev/dl/go1.24.4.linux-${GO_ARCH}.tar.gz" | tar -xz -C /usr/local
    fi

    ensure_binstall() {
      if ! command -v cargo-binstall >/dev/null 2>&1; then
        curl -L --proto "=https" --tlsv1.2 -sSf https://raw.githubusercontent.com/cargo-bins/cargo-binstall/main/install-from-binstall-release.sh | bash
      fi
    }

    if [ "${VERCEL_CI_NEED_NEXTEST:-0}" = "1" ] && ! command -v cargo-nextest >/dev/null 2>&1; then
      ensure_binstall
      cargo binstall --no-confirm --locked cargo-nextest@0.9.133
    fi

    if [ "${VERCEL_CI_NEED_WASM_PACK:-0}" = "1" ] && ! command -v wasm-pack >/dev/null 2>&1; then
      ensure_binstall
      cargo binstall --no-confirm wasm-pack
    fi

    if [ "${VERCEL_CI_ENABLE_SCCACHE:-0}" = "1" ] && [ -n "${TURBO_TOKEN:-}" ]; then
      if ! command -v sccache >/dev/null 2>&1; then
        ensure_binstall
        cargo binstall --no-confirm --git https://github.com/vercel/sccache sccache || true
      fi
      if command -v sccache >/dev/null 2>&1; then
        export RUSTC_WRAPPER=sccache
        export CARGO_INCREMENTAL=0
        export SCCACHE_BASEDIRS="$PWD"
        export SCCACHE_IDLE_TIMEOUT=0
        export SCCACHE_DIR="${HOME}/.sccache"
        export SCCACHE_RUST_CRATE_TYPE_ALLOW_HASH=v1
        export SCCACHE_IGNORE_SERVER_IO_ERROR=1
        export SCCACHE_MULTILEVEL_CHAIN="disk,vercel_artifacts"
        export SCCACHE_VERCEL_ARTIFACTS_ENDPOINT="${TURBO_API:-https://api.vercel.com}"
        export SCCACHE_VERCEL_ARTIFACTS_TOKEN="${TURBO_TOKEN}"
        export SCCACHE_VERCEL_ARTIFACTS_TEAM_SLUG="${TURBO_TEAM:-}"
        sccache --start-server || true
      fi
    fi

    exec "$@"
  ' -- "$@"
