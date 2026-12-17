#!/usr/bin/env bash
# Load a Linux GNU native addon on the oldest glibc we support.
#
# Usage: scripts/native-addon-glibc-runtime-test.sh <addon.node> <triple>
#
# Runs scripts/native-addon-smoke-test.js inside a pinned AlmaLinux 8 container
# (glibc 2.28, the RHEL 8 baseline Node.js's official Linux builds target) with
# an official Node.js release, so every library the addon needs comes from that
# old runtime. Must run on a host of the addon's architecture with Docker (no
# emulation): use an arm64 runner for aarch64 addons.
#
# The runtime's glibc must equal MAX_GLIBC_VERSION in
# scripts/check-native-glibc.sh; if that changes, change RUNTIME_IMAGE too.

set -euo pipefail

# almalinux:8 (multi-arch index digest), glibc 2.28.
RUNTIME_IMAGE=almalinux:8@sha256:768bedc30fe0a536adb0a65d2eddb7caad364e514fbddd0ae9e026975f590342
# Official Node.js release (from https://nodejs.org/dist/v20.20.2/SHASUMS256.txt).
# Node 20 is the oldest release line Next.js supports.
NODE_VERSION=20.20.2
NODE_SHA256_X64=df770b2a6f130ed8627c9782c988fda9669fa23898329a61a871e32f965e007d
NODE_SHA256_ARM64=73093db209e4e9e09dd7d15a47aeaab1b74833830df03efa5f942a1122c5fa71

[ "$#" -eq 2 ] || { echo "usage: $0 <addon.node> <triple>" >&2; exit 2; }
ADDON=$1
TRIPLE=$2
[ -f "$ADDON" ] || { echo "native-addon-glibc-runtime-test: file not found: $ADDON" >&2; exit 1; }

case "$TRIPLE" in
  x86_64-unknown-linux-gnu) NODE_ARCH=x64 NODE_SHA256=$NODE_SHA256_X64 HOST_ARCH=x86_64 ;;
  aarch64-unknown-linux-gnu) NODE_ARCH=arm64 NODE_SHA256=$NODE_SHA256_ARM64 HOST_ARCH=aarch64 ;;
  *) echo "native-addon-glibc-runtime-test: unsupported target: $TRIPLE" >&2; exit 1 ;;
esac
if [ "$(uname -m)" != "$HOST_ARCH" ]; then
  echo "native-addon-glibc-runtime-test: $TRIPLE must be tested on a $HOST_ARCH host (this is $(uname -m))" >&2
  exit 1
fi

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
RUNTIME_GLIBC=$(sed -n 's/^MAX_GLIBC_VERSION=//p' "$REPO_ROOT/scripts/check-native-glibc.sh")
[ -n "$RUNTIME_GLIBC" ] || { echo "native-addon-glibc-runtime-test: MAX_GLIBC_VERSION not found" >&2; exit 1; }
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

NODE_TARBALL="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
curl -fsSL --retry 3 -o "$WORK/$NODE_TARBALL" "https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TARBALL}"
echo "$NODE_SHA256  $WORK/$NODE_TARBALL" | sha256sum -c --quiet -
mkdir "$WORK/node"
tar -xJf "$WORK/$NODE_TARBALL" -C "$WORK/node" --strip-components=1

mkdir "$WORK/addon"
cp "$ADDON" "$WORK/addon/"
cp "$REPO_ROOT/scripts/native-addon-smoke-test.js" "$WORK/"

docker run --rm --network none \
  -v "$WORK:/work:ro" \
  -w /work \
  "$RUNTIME_IMAGE" \
  /work/node/bin/node /work/native-addon-smoke-test.js \
  "/work/addon/$(basename "$ADDON")" "$TRIPLE" "$RUNTIME_GLIBC"
