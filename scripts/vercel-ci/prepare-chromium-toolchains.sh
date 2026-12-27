#!/usr/bin/env bash
set -euo pipefail

# Downloads and caches the Linux toolchains required by `run-chromium-ubuntu.sh`
# (pinned Node 20.9.0 + Corepack 0.34.7, Go 1.24.13, and Playwright's Chromium
# headless shell + ffmpeg) into `.vercel-ci-cache/chromium-toolchains/linux-<arch>/`
# so Turborepo Remote Cache restores them across all test shards instead of
# downloading them on every shard.
#
# Bump `PLAYWRIGHT_EXPECTED_VERSION` when upgrading `playwright` in package.json
# to refresh the cached browser revisions. If a PR bumps `playwright` without
# updating this file, `run-chromium-ubuntu.sh` detects the missing revision and
# falls back to downloading it directly.

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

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

NODE_VERSION="20.9.0"
NODE_SHA256_X64="f0919f092fbf74544438907fa083c21e76b2d7a4bc287f0607ada1553ef16f60"
NODE_SHA256_ARM64="d2a7dbeeb274bfd16b579d2cafb92f673010df36c83a5b55de3916aad6806a6a"
COREPACK_VERSION="0.34.7"

GO_VERSION="1.24.13"
GO_SHA256_AMD64="1fc94b57134d51669c72173ad5d49fd62afb0f1db9bf3f798fd98ee423f8d730"
GO_SHA256_ARM64="74d97be1cc3a474129590c67ebf748a96e72d9f3a2b6fef3ed3275de591d49b3"

PLAYWRIGHT_EXPECTED_VERSION="1.61.0"

OS_NAME="$(uname -s)"
if [ "$OS_NAME" != "Linux" ]; then
  echo "prepare-chromium-toolchains.sh only supports Linux (found $OS_NAME)" >&2
  exit 1
fi

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64)
    NODE_ARCH="x64"
    NODE_SHA256="$NODE_SHA256_X64"
    GO_ARCH="amd64"
    GO_SHA256="$GO_SHA256_AMD64"
    ;;
  aarch64|arm64)
    NODE_ARCH="arm64"
    NODE_SHA256="$NODE_SHA256_ARM64"
    GO_ARCH="arm64"
    GO_SHA256="$GO_SHA256_ARM64"
    ;;
  *)
    echo "Unsupported arch: $ARCH" >&2
    exit 1
    ;;
esac

CACHE_ROOT="$REPO_ROOT/.vercel-ci-cache/chromium-toolchains"
OUT_DIR="${CACHE_ROOT}/linux-${NODE_ARCH}"
mkdir -p "$REPO_ROOT/.vercel-ci-cache"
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

NODE_DIR="${STAGING_DIR}/node-${NODE_VERSION}"
GO_DIR="${STAGING_DIR}/go"
PW_DIR="${STAGING_DIR}/ms-playwright"
mkdir -p "$NODE_DIR" "$GO_DIR" "$PW_DIR" "$NPM_CACHE_DIR"

# 1. Background: download and verify Node 20.9.0 + install Corepack 0.34.7
#    using an isolated npm cache inside staging so we never mutate the caller's
#    global npm cache.
(
  archive="${STAGING_DIR}/node.tar.gz"
  curl --retry 3 -fsSL -o "$archive" \
    "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.gz"
  printf '%s  %s\n' "$NODE_SHA256" "$archive" | sha256sum --check --status
  tar -xzf "$archive" -C "$NODE_DIR" --strip-components=1
  rm -f "$archive"

  PATH="${NODE_DIR}/bin:${PATH}" \
    npm_config_cache="$NPM_CACHE_DIR" \
    npm install -g --prefix "$NODE_DIR" --no-fund --no-audit "corepack@${COREPACK_VERSION}" >/dev/null
  PATH="${NODE_DIR}/bin:${PATH}" \
    "${NODE_DIR}/bin/corepack" enable --install-directory "${NODE_DIR}/bin"

  test "$("${NODE_DIR}/bin/node" -v)" = "v${NODE_VERSION}"
  test -x "${NODE_DIR}/bin/pnpm"
) &
NODE_PID=$!

# 2. Background: download and verify Go 1.24.13.
(
  archive="${STAGING_DIR}/go.tar.gz"
  curl --retry 3 -fsSL -o "$archive" \
    "https://go.dev/dl/go${GO_VERSION}.linux-${GO_ARCH}.tar.gz"
  printf '%s  %s\n' "$GO_SHA256" "$archive" | sha256sum --check --status
  tar -xzf "$archive" -C "$GO_DIR" --strip-components=1
  rm -f "$archive"

  "${GO_DIR}/bin/go" version >/dev/null
) &
GO_PID=$!

# 3. Background: download Playwright Chromium headless shell (and its paired
#    ffmpeg binary).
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
node=${NODE_VERSION}
corepack=${COREPACK_VERSION}
go=${GO_VERSION}
playwright=${INSTALLED_PW_VER}
playwright_expected=${PLAYWRIGHT_EXPECTED_VERSION}
EOF

# Remove any sibling architecture directories so the Turbo output glob only
# archives the current platform's toolchains.
rm -rf "$CACHE_ROOT"
mkdir -p "$CACHE_ROOT"
mv "$STAGING_DIR" "$OUT_DIR"
trap - EXIT

echo "Prepared Chromium CI toolchains at ${OUT_DIR} (node=${NODE_VERSION}, go=${GO_VERSION}, playwright=${INSTALLED_PW_VER})"
