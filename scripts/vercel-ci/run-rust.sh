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
  --env VERCEL_CI_NODE_VERSION
  --env VERCEL_CI_NEED_GO
  --env VERCEL_CI_NEED_NEXTEST
  --env VERCEL_CI_NEED_MIRI
  --env VERCEL_CI_NEED_PYTHON
  --env VERCEL_CI_NEED_CHROMIUM
  --env TURBOPACK_BENCH_COUNTS
  --env TURBOPACK_BENCH_PROGRESS
  --env MIRIFLAGS
  --env RUSTDOCFLAGS
  --env WASI_SETUP_CACHE_DIR
  --env CFLAGS
)

while IFS='=' read -r name _; do
  case "$name" in
    SCCACHE_*) ENV_ARGS+=(--env "$name") ;;
  esac
done < <(env)

DOCKER_RUN_ARGS=(--rm --init --user root)
if [ "${VERCEL_CI_NEED_CHROMIUM:-}" = "1" ]; then
  DOCKER_RUN_ARGS+=(--ipc=host)
fi

exec "$DOCKER_BIN" "${DOCKER_SUBCMD[@]}" \
  "${DOCKER_RUN_ARGS[@]}" \
  --volume "$REPO_ROOT:$REPO_ROOT" \
  --workdir "$REPO_ROOT" \
  "${ENV_ARGS[@]}" \
  "$IMAGE" \
  bash -euo pipefail -c '
    export CARGO_BUILD_WARNINGS="${CARGO_BUILD_WARNINGS:-deny}"
    export RUST_BACKTRACE="${RUST_BACKTRACE:-0}"
    export PATH="$HOME/.cargo/bin:/usr/local/go/bin:$PATH"

    git config --global --add safe.directory "$PWD"
    git config --global user.name "vercel-ci-bot"
    git config --global user.email "infra+ci@vercel.com"

    # Install pinned nightly toolchain from rust-toolchain.toml if not pre-baked.
    rustc --version >/dev/null 2>&1 || rustup show active-toolchain >/dev/null

    if [ "${VERCEL_CI_NEED_MIRI:-}" = "1" ]; then
      rustup component add rust-src
    fi

    APT_PKGS=()
    command -v jq >/dev/null 2>&1 || APT_PKGS+=(jq)
    command -v xz >/dev/null 2>&1 || APT_PKGS+=(xz-utils)
    command -v clang >/dev/null 2>&1 || APT_PKGS+=(clang)
    command -v cmake >/dev/null 2>&1 || APT_PKGS+=(cmake)
    command -v pkg-config >/dev/null 2>&1 || APT_PKGS+=(pkg-config)
    if [ "${VERCEL_CI_NEED_PYTHON:-}" = "1" ]; then
      command -v python3 >/dev/null 2>&1 || APT_PKGS+=(python3)
      if ! python3 -c "import distutils" >/dev/null 2>&1; then
        APT_PKGS+=(python3-setuptools)
      fi
    fi
    if [ "${VERCEL_CI_NEED_CHROMIUM:-}" = "1" ]; then
      if ! command -v chromium >/dev/null 2>&1 && ! command -v google-chrome >/dev/null 2>&1; then
        APT_PKGS+=(chromium)
      fi
    fi
    if [ ${#APT_PKGS[@]} -gt 0 ]; then
      apt-get update -qq
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "${APT_PKGS[@]}" >/dev/null
    fi
    if [ "${VERCEL_CI_NEED_CHROMIUM:-}" = "1" ] && [ -z "${CHROME:-}" ]; then
      CHROME_BIN="$(command -v chromium || command -v google-chrome || true)"
      if [ -n "$CHROME_BIN" ]; then
        export CHROME="$CHROME_BIN"
      fi
    fi

    NODE_REQ="${VERCEL_CI_NODE_VERSION:-24}"
    CURRENT_NODE="$(node -v 2>/dev/null || true)"
    NEED_NODE=1
    if [[ "$NODE_REQ" == *.*.* ]]; then
      if [ "$CURRENT_NODE" = "v${NODE_REQ}" ]; then
        NEED_NODE=0
      fi
    else
      case "$CURRENT_NODE" in
        "v${NODE_REQ}."*) NEED_NODE=0 ;;
      esac
    fi
    if [ "$NEED_NODE" = "1" ]; then
      ARCH="$(uname -m)"
      case "$ARCH" in
        x86_64) NODE_ARCH=x64 ;;
        aarch64|arm64) NODE_ARCH=arm64 ;;
        *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
      esac
      TARGET_VER="$NODE_REQ"
      if [[ "$TARGET_VER" != *.*.* ]]; then
        TARGET_VER="$(curl --retry 3 -fsSL https://nodejs.org/dist/index.json | jq -r "[.[] | select(.version | startswith(\"v${TARGET_VER}.\"))][0].version" | sed "s/^v//")"
      fi
      curl --retry 3 -fsSL "https://nodejs.org/dist/v${TARGET_VER}/node-v${TARGET_VER}-linux-${NODE_ARCH}.tar.xz" \
        | tar -xJ -C /usr/local --strip-components=1
      npm install -g corepack@0.34.7 >/dev/null 2>&1
      corepack enable
    elif ! command -v pnpm >/dev/null 2>&1; then
      npm install -g corepack@0.34.7 >/dev/null 2>&1
      corepack enable
    fi

    if [ "${VERCEL_CI_NEED_GO:-}" = "1" ] && ! command -v go >/dev/null 2>&1; then
      GO_VERSION="1.24.13"
      ARCH="$(uname -m)"
      case "$ARCH" in
        x86_64)
          GO_ARCH=amd64
          GO_SHA256="1fc94b57134d51669c72173ad5d49fd62afb0f1db9bf3f798fd98ee423f8d730"
          ;;
        aarch64|arm64)
          GO_ARCH=arm64
          GO_SHA256="74d97be1cc3a474129590c67ebf748a96e72d9f3a2b6fef3ed3275de591d49b3"
          ;;
        *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
      esac
      GO_TAR="$(mktemp)"
      curl --retry 3 -fsSL -o "$GO_TAR" "https://go.dev/dl/go${GO_VERSION}.linux-${GO_ARCH}.tar.gz"
      printf "%s  %s\n" "$GO_SHA256" "$GO_TAR" | sha256sum --check --status
      tar -xzf "$GO_TAR" -C /usr/local
      rm -f "$GO_TAR"
    fi

    if [ "${VERCEL_CI_NEED_NEXTEST:-}" = "1" ] && ! command -v cargo-nextest >/dev/null 2>&1; then
      NEXTEST_VERSION="0.9.133"
      ARCH="$(uname -m)"
      case "$ARCH" in
        x86_64)
          NEXTEST_TARGET=x86_64-unknown-linux-musl
          NEXTEST_SHA256="c42e03975841e4de3d7b80de39683a57f916532f349c1783f736bd55a9388d90"
          ;;
        aarch64|arm64)
          NEXTEST_TARGET=aarch64-unknown-linux-musl
          NEXTEST_SHA256="27495080ed27032e3bf019a50d2d72b7d85fe48c6391cf24de80d5157771049f"
          ;;
        *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
      esac
      NEXTEST_TAR="$(mktemp)"
      curl --retry 3 -fsSL -o "$NEXTEST_TAR" \
        "https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-${NEXTEST_VERSION}/cargo-nextest-${NEXTEST_VERSION}-${NEXTEST_TARGET}.tar.gz"
      printf "%s  %s\n" "$NEXTEST_SHA256" "$NEXTEST_TAR" | sha256sum --check --status
      tar -xzf "$NEXTEST_TAR" -C /usr/local/bin cargo-nextest
      chmod 0755 /usr/local/bin/cargo-nextest
      rm -f "$NEXTEST_TAR"
    fi

    exec "$@"
  ' -- "$@"
