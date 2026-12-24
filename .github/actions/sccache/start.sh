#!/usr/bin/env bash
set -euo pipefail

# Default TURBO_API to Vercel's public API when the workflow does not set it.
if [ -z "${TURBO_API:-}" ]; then
  export TURBO_API="https://api.vercel.com"
  echo "TURBO_API=${TURBO_API}" >> "$GITHUB_ENV"
fi

# Exported by `vercel/setup-turborepo-remote-cache-action`, and unset entirely
# when that step was skipped. Bind them so the substring expansions below don't
# trip `set -u`, which rejects an unset name even in `${var:0:3}`.
TURBO_TOKEN="${TURBO_TOKEN:-}"
TURBO_TEAM="${TURBO_TEAM:-}"

if [ -z "$TURBO_TOKEN" ]; then
  echo "WARNING: no TURBO_TOKEN available"
fi

echo "::add-mask::${TURBO_TOKEN}"
echo "Cache endpoint: ${TURBO_API:0:9}..."
echo "TURBO_TOKEN: ${TURBO_TOKEN:0:3}..."
echo "TURBO_TEAM: ${TURBO_TEAM}"

# Set env vars for the sccache server (export) and subsequent steps (GITHUB_ENV).
set_env() {
  export "$1=$2"
  echo "$1=$2" >> "$GITHUB_ENV"
}

set_env CARGO_INCREMENTAL 0

# Download the pinned vercel/sccache fork release directly from GitHub Releases
# with SHA-256 verification and retries. Avoids `cargo binstall --git`, which
# performs an unretried shallow git clone (`git-upload-pack`) on every job and
# can fall back to upstream mozilla/sccache (missing vercel_artifacts).
SCCACHE_VERSION="v1.0.20260416"
case "$(uname -s):$(uname -m)" in
  Linux:x86_64)
    SCCACHE_TARGET="x86_64-unknown-linux-musl"
    SCCACHE_SHA256="dca4987ad84a0fd8460cc4afccbfe9fa253efaf208d1b6628dea951f130515a0"
    ;;
  Linux:aarch64|Linux:arm64)
    SCCACHE_TARGET="aarch64-unknown-linux-musl"
    SCCACHE_SHA256="93ffe6f25352e19088d333b311969ed18abdc4c2ce77d29dd694fb9ebc7a3d01"
    ;;
  *)
    echo "::warning::Unsupported platform for sccache: $(uname -s):$(uname -m); continuing without sccache"
    exit 0
    ;;
esac

CARGO_BIN_DIR="${CARGO_HOME:-$HOME/.cargo}/bin"
mkdir -p "$CARGO_BIN_DIR"
export PATH="${CARGO_BIN_DIR}:${PATH}"

SCCACHE_URL="https://github.com/vercel/sccache/releases/download/${SCCACHE_VERSION}/sccache-${SCCACHE_TARGET}.tar.gz"
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
archive="${tmp_dir}/sccache.tar.gz"

if ! curl -fsSL --retry 3 --retry-delay 2 --retry-all-errors --connect-timeout 15 --max-time 60 -o "$archive" "$SCCACHE_URL"; then
  echo "::warning::Failed to download ${SCCACHE_URL}; continuing without sccache"
  exit 0
fi

if ! echo "${SCCACHE_SHA256}  ${archive}" | sha256sum --check --status; then
  echo "::error::Checksum mismatch for ${SCCACHE_URL}: expected ${SCCACHE_SHA256}, got $(sha256sum "$archive" | awk '{print $1}')"
  exit 1
fi

tar -xzf "$archive" -C "$tmp_dir" sccache
install -m 755 "${tmp_dir}/sccache" "${CARGO_BIN_DIR}/sccache"
sccache --version

# Enable per-job (e.g. via build_reusable.yml) or uncomment to enable globally.
#set_env RUSTC_WRAPPER sccache
set_env SCCACHE_BASEDIRS "${INPUT_BASE_DIR:-${GITHUB_WORKSPACE}}"
set_env SCCACHE_IDLE_TIMEOUT 0
set_env SCCACHE_DIR "${HOME}/.sccache"
set_env SCCACHE_RUST_CRATE_TYPE_ALLOW_HASH v1
set_env SCCACHE_ERROR_LOG "${RUNNER_TEMP:-/tmp}/sccache-error.log"

# Gracefully fall back to local compilation if the remote cache is unreachable.
set_env SCCACHE_IGNORE_SERVER_IO_ERROR 1

# Configure remote cache if token is available, otherwise disk-only.
if [ -n "${TURBO_TOKEN:-}" ]; then
  set_env SCCACHE_MULTILEVEL_CHAIN "disk,vercel_artifacts"
  set_env SCCACHE_VERCEL_ARTIFACTS_ENDPOINT "${TURBO_API}"
  set_env SCCACHE_VERCEL_ARTIFACTS_TOKEN "${TURBO_TOKEN}"
  set_env SCCACHE_VERCEL_ARTIFACTS_TEAM_SLUG "${TURBO_TEAM}"
fi

# Start the sccache daemon.
echo "SCCACHE_BASEDIRS=${SCCACHE_BASEDIRS}"
sccache --start-server 2>&1 || echo "WARNING: sccache failed to start"
sccache --show-stats 2>&1 | grep -E "Cache location|Base directories" || true
