#!/usr/bin/env bash
set -euo pipefail

# Preview builds can skip native targets. Check every supported SWC package
# that was built, using the packed files rather than the staging directory.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for swc in packages/next-swc/native/next-swc.*.node; do
  platform=${swc##*/next-swc.}
  platform=${platform%.node}
  case "$platform" in
    linux-x64-*)   name=switchyard-linux-amd64;  expected='ELF 64-bit*x86-64' ;;
    linux-arm64-*) name=switchyard-linux-arm64;  expected='ELF 64-bit*aarch64' ;;
    darwin-x64)    name=switchyard-darwin-amd64; expected='Mach-O 64-bit*x86_64' ;;
    darwin-arm64)  name=switchyard-darwin-arm64; expected='Mach-O 64-bit*arm64' ;;
    *) continue ;;
  esac

  echo "Checking @next/swc-$platform for $name"
  rm -f "$tmp/package/$name"
  tar -xzf "$1/@next/swc-$platform/"*.tgz -C "$tmp" "package/$name"
  binary="$tmp/package/$name"
  kind=$(file -b "$binary")
  if [[ ! -x "$binary" || "$kind" != $expected* ]]; then
    echo "Expected executable $name ($expected), got $kind with mode $(stat -c %a "$binary")" >&2
    exit 1
  fi
done
