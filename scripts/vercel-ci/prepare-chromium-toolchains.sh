#!/usr/bin/env bash
set -euo pipefail

# Downloads and caches the Linux toolchains required by `run-chromium-ubuntu.sh`
# (pinned Node 20.9.0 + Corepack 0.34.7, Go 1.24.13, and Playwright's Chromium
# headless shell + ffmpeg) into `.vercel-ci-cache/chromium-toolchains/<target>/`
# so Turborepo Remote Cache restores them across all test shards instead of
# downloading them on every shard.
#
# Usage: prepare-chromium-toolchains.sh <linux-x64|linux-arm64>
#
# Passing an explicit target platform (and scoping the Turbo task and outputs to
# that platform) prevents cross-architecture Remote Cache collisions. Turborepo
# automatically hashes root `package.json` and external dependencies, so
# Playwright upgrades refresh this cache automatically.

if [ $# -ne 1 ]; then
  echo "Usage: $0 <linux-x64|linux-arm64>" >&2
  exit 1
fi

TARGET_PLATFORM="$1"

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# shellcheck source=scripts/vercel-ci/chromium-toolchain-versions.sh
source "${REPO_ROOT}/scripts/vercel-ci/chromium-toolchain-versions.sh"

export CI="${CI:-true}"
export NEXT_TELEMETRY_DISABLED=1
export BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA=1

if [ -z "${NODE_EXTRA_CA_CERTS:-}" ]; then
  if [ -n "${SSL_CERT_FILE:-}" ] && [ -f "${SSL_CERT_FILE}" ]; then
    export NODE_EXTRA_CA_CERTS="$SSL_CERT_FILE"
  elif [ -f /etc/ssl/certs/ca-certificates.crt ]; then
    export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
  fi
fi

OS_NAME="$(uname -s)"
if [ "$OS_NAME" != "Linux" ]; then
  echo "prepare-chromium-toolchains.sh only supports Linux (found $OS_NAME)" >&2
  exit 1
fi

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64)
    HOST_PLATFORM="linux-x64"
    NODE_ARCH="x64"
    GO_ARCH="amd64"
    ;;
  aarch64|arm64)
    HOST_PLATFORM="linux-arm64"
    NODE_ARCH="arm64"
    GO_ARCH="arm64"
    ;;
  *)
    echo "Unsupported arch: $ARCH" >&2
    exit 1
    ;;
esac

if [ "$TARGET_PLATFORM" != "$HOST_PLATFORM" ]; then
  echo "Requested platform ${TARGET_PLATFORM} does not match host ${HOST_PLATFORM}" >&2
  exit 1
fi

CACHE_ROOT="${REPO_ROOT}/.vercel-ci-cache/chromium-toolchains"
OUT_DIR="${CACHE_ROOT}/${TARGET_PLATFORM}"
mkdir -p "${REPO_ROOT}/.vercel-ci-cache"
STAGING_DIR="$(mktemp -d "${REPO_ROOT}/.vercel-ci-cache/.staging.XXXXXX")"
NPM_CACHE_DIR="${STAGING_DIR}/.npm-cache"
NODE_PID=""
GO_PID=""
PW_PID=""

cleanup() {
  local pid
  for pid in "$NODE_PID" "$GO_PID" "$PW_PID"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
    fi
  done
  rm -rf "$STAGING_DIR"
}
trap cleanup EXIT

NODE_DIR="${STAGING_DIR}/node-${VERCEL_CI_NODE_VERSION}"
GO_DIR="${STAGING_DIR}/go"
PW_DIR="${STAGING_DIR}/ms-playwright"
mkdir -p "$NODE_DIR" "$GO_DIR" "$PW_DIR" "$NPM_CACHE_DIR"

# 1. Background: download and verify Node + install Corepack into staging.
(
  download_verified_node "$VERCEL_CI_NODE_VERSION" "$NODE_ARCH" "$NODE_DIR" "$NPM_CACHE_DIR"
) &
NODE_PID=$!

# 2. Background: download and verify Go.
(
  download_verified_go "$GO_ARCH" "$GO_DIR"
) &
GO_PID=$!

# 3. Background: download Playwright Chromium headless shell + paired ffmpeg.
(
  PLAYWRIGHT_BROWSERS_PATH="$PW_DIR" \
    ./node_modules/.bin/playwright install --only-shell chromium >/dev/null
  # Playwright writes absolute back-links under `.links/` for uninstall GC;
  # remove them so the cached artifact stays path-independent.
  rm -rf "${PW_DIR}/.links"
  shell_bin="$(find "$PW_DIR" -type f \( -name chrome-headless-shell -o -name headless_shell \) -print -quit)"
  if [ -z "$shell_bin" ] || [ ! -x "$shell_bin" ]; then
    echo "Chromium headless shell binary not found under $PW_DIR" >&2
    exit 1
  fi
  ffmpeg_bin="$(find "$PW_DIR" -type f \( -name 'ffmpeg-linux*' -o -name ffmpeg \) -print -quit)"
  if [ -z "$ffmpeg_bin" ] || [ ! -x "$ffmpeg_bin" ]; then
    echo "Playwright ffmpeg binary not found under $PW_DIR" >&2
    exit 1
  fi
) &
PW_PID=$!

# Reap all background workers before inspecting failures so cleanup never races
# an active writer.
NODE_RC=0
GO_RC=0
PW_RC=0
wait "$NODE_PID" || NODE_RC=$?
NODE_PID=""
wait "$GO_PID" || GO_RC=$?
GO_PID=""
wait "$PW_PID" || PW_RC=$?
PW_PID=""

if [ "$NODE_RC" -ne 0 ] || [ "$GO_RC" -ne 0 ] || [ "$PW_RC" -ne 0 ]; then
  echo "Toolchain preparation failed (node=$NODE_RC, go=$GO_RC, playwright=$PW_RC)" >&2
  exit 1
fi

rm -rf "$NPM_CACHE_DIR"

INSTALLED_PW_VER="$(node -p 'require("./node_modules/playwright/package.json").version')"
cat > "${STAGING_DIR}/manifest.txt" <<EOF
os=linux
arch=${NODE_ARCH}
node=${VERCEL_CI_NODE_VERSION}
corepack=${VERCEL_CI_COREPACK_VERSION}
go=${VERCEL_CI_GO_VERSION}
playwright=${INSTALLED_PW_VER}
EOF

mkdir -p "$CACHE_ROOT"
OLD_DIR=""
if [ -e "$OUT_DIR" ]; then
  OLD_DIR="${CACHE_ROOT}/.${TARGET_PLATFORM}.old.$$"
  rm -rf "$OLD_DIR"
  mv "$OUT_DIR" "$OLD_DIR"
fi
mv "$STAGING_DIR" "$OUT_DIR"
trap - EXIT
if [ -n "$OLD_DIR" ]; then
  rm -rf "$OLD_DIR"
fi

echo "Prepared Chromium CI toolchains at ${OUT_DIR} (node=${VERCEL_CI_NODE_VERSION}, go=${VERCEL_CI_GO_VERSION}, playwright=${INSTALLED_PW_VER})"
