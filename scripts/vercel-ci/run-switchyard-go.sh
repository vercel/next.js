#!/usr/bin/env bash
set -euo pipefail

# Runs Switchyard's Go unit tests under the race detector and lints Go code
# with a SHA256-verified prebuilt golangci-lint binary. Scoped to
# `packages/next/src/server/switchyard/**` in turbo.json so Turbo Remote Cache
# skips this task on PRs that do not touch Switchyard's Go sources.

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# shellcheck source=scripts/vercel-ci/chromium-toolchain-versions.sh
source "${REPO_ROOT}/scripts/vercel-ci/chromium-toolchain-versions.sh"

GOLANGCI_LINT_VERSION="2.15.0"
GOLANGCI_LINT_SHA256_AMD64="9b7fe6a6bf6334b98decf8d86b11415ea7889afdabdd1959fdce23af2a9ebcea"
GOLANGCI_LINT_SHA256_ARM64="b4d8f17068b35ee6060cc2f69a16fb48740d706fbba81661c318649c114a6998"

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64)
    NODE_ARCH=x64
    GO_ARCH=amd64
    GOLANGCI_LINT_SHA256="$GOLANGCI_LINT_SHA256_AMD64"
    ;;
  aarch64|arm64)
    NODE_ARCH=arm64
    GO_ARCH=arm64
    GOLANGCI_LINT_SHA256="$GOLANGCI_LINT_SHA256_ARM64"
    ;;
  *)
    echo "Unsupported arch: $ARCH" >&2
    exit 1
    ;;
esac

WORK_DIR="$(mktemp -d /tmp/vercel-ci-switchyard-go.XXXXXX)"
LINT_PID=""
cleanup() {
  if [ -n "$LINT_PID" ] && kill -0 "$LINT_PID" 2>/dev/null; then
    kill "$LINT_PID" 2>/dev/null || true
    wait "$LINT_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

# Download and verify the prebuilt golangci-lint binary in the background while
# Go tests run.
LINT_DIR="${WORK_DIR}/golangci-lint"
(
  archive="${WORK_DIR}/golangci-lint.tar.gz"
  curl --retry 3 -fsSL -o "$archive" \
    "https://github.com/golangci/golangci-lint/releases/download/v${GOLANGCI_LINT_VERSION}/golangci-lint-${GOLANGCI_LINT_VERSION}-linux-${GO_ARCH}.tar.gz"
  printf '%s  %s\n' "$GOLANGCI_LINT_SHA256" "$archive" | sha256sum --check --status
  mkdir -p "$LINT_DIR"
  tar -xzf "$archive" -C "$LINT_DIR" --strip-components=1
  rm -f "$archive"
) &
LINT_PID=$!

# Reuse Turbo-cached Go from prepare-chromium-toolchains when available, else
# fall back to the verified download helper.
TOOLCHAIN_CACHE="${REPO_ROOT}/.vercel-ci-cache/chromium-toolchains/linux-${NODE_ARCH}"
TOOLCHAIN_MANIFEST="${TOOLCHAIN_CACHE}/manifest.txt"
CACHED_GO_BIN="${TOOLCHAIN_CACHE}/go/bin/go"
if ! command -v go >/dev/null 2>&1; then
  if [ -f "$TOOLCHAIN_MANIFEST" ] \
    && grep -qxF "os=linux" "$TOOLCHAIN_MANIFEST" \
    && grep -qxF "arch=${NODE_ARCH}" "$TOOLCHAIN_MANIFEST" \
    && grep -qxF "go=${VERCEL_CI_GO_VERSION}" "$TOOLCHAIN_MANIFEST" \
    && [ -x "$CACHED_GO_BIN" ] \
    && "$CACHED_GO_BIN" version 2>/dev/null | grep -q "go${VERCEL_CI_GO_VERSION}"; then
    export PATH="${TOOLCHAIN_CACHE}/go/bin:$PATH"
  else
    GO_DIR="${WORK_DIR}/go"
    download_verified_go "$GO_ARCH" "$GO_DIR"
    export PATH="${GO_DIR}/bin:$PATH"
  fi
fi

# Run Switchyard's unit tests under Go's race detector (request targets and
# headers byte for byte, timeouts, shutdown).
go -C packages/next/src/server/switchyard test -race ./...

wait "$LINT_PID"
LINT_PID=""

# Lint rules from packages/next/src/server/switchyard/.golangci.yml.
(
  cd packages/next/src/server/switchyard
  "${LINT_DIR}/golangci-lint" run
)
