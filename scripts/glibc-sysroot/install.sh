#!/usr/bin/env bash
# Assemble the glibc 2.28 target sysroots for Linux GNU native addon builds.
#
# Usage: scripts/glibc-sysroot/install.sh <manifest.txt> <dest>
#
# Downloads each RPM listed in the manifest (see manifest.txt for the format and
# how to update it), verifies its sha256 and extracts it into <dest>/<arch>.
# The result is one sysroot per target arch (x86_64, aarch64) containing:
#   - glibc 2.28 shared libraries, linker scripts and headers,
#   - Linux kernel headers,
#   - GCC 8's CRT objects and libgcc (static + libgcc_s).
# Everything else from the gcc package (compiler binaries, sanitizers, ...) is
# removed: the builds use the image's clang/lld, which only take the CRT objects
# and libgcc from here via --gcc-toolchain.
#
# <dest>/MANIFEST_SHA256 records the manifest's hash. docker-native-build.sh
# uses it to keep compiler caches built against different sysroots apart.
#
# Needs: curl, sha256sum, rpm2cpio, cpio.

set -euo pipefail

[ "$#" -eq 2 ] || { echo "usage: $0 <manifest.txt> <dest>" >&2; exit 1; }
MANIFEST=$1
DEST=$2

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$DEST"
COUNT=0
while read -r ARCH SHA URL; do
  case "$ARCH" in '' | '#'*) continue ;; esac
  case "$ARCH" in
    x86_64 | aarch64) ;;
    *) echo "install.sh: unsupported arch '$ARCH' in $MANIFEST" >&2; exit 1 ;;
  esac
  [ -n "$URL" ] || { echo "install.sh: malformed line for $ARCH in $MANIFEST" >&2; exit 1; }
  RPM="$TMP/$(basename "$URL")"
  curl -fsSL --retry 3 -o "$RPM" "$URL"
  echo "$SHA  $RPM" | sha256sum -c --quiet -
  mkdir -p "$DEST/$ARCH"
  # Create the parent directories of every entry ourselves: the cpio shipped in
  # the builder image (Ubuntu 20.04, 2.13) doesn't create them for symlink
  # entries (e.g. lib/ld-linux-aarch64.so.1, whose directory no package in
  # this manifest owns) and fails with ENOENT.
  rpm2cpio "$RPM" > "$RPM.cpio"
  (
    cd "$DEST/$ARCH"
    cpio -it --quiet < "$RPM.cpio" | while read -r ENTRY; do dirname "$ENTRY"; done | sort -u | xargs -d '\n' mkdir -p
    cpio -idm --quiet --no-absolute-filenames < "$RPM.cpio"
  )
  rm -f "$RPM" "$RPM.cpio"
  COUNT=$((COUNT + 1))
done < "$MANIFEST"

[ "$COUNT" -gt 0 ] || { echo "install.sh: no packages in $MANIFEST" >&2; exit 1; }

for ARCH in x86_64 aarch64; do
  ROOT="$DEST/$ARCH"
  [ -d "$ROOT" ] || { echo "install.sh: no packages for $ARCH" >&2; exit 1; }
  GCC_DIR=$(echo "$ROOT"/usr/lib/gcc/"$ARCH"-redhat-linux/*)
  [ -f "$GCC_DIR/crtbeginS.o" ] || { echo "install.sh: CRT objects missing in $GCC_DIR" >&2; exit 1; }

  # Keep only what linking a shared library needs from the gcc package.
  find "$GCC_DIR" -mindepth 1 -maxdepth 1 \
    ! -name 'crt*.o' ! -name 'libgcc.a' ! -name 'libgcc_eh.a' ! -name 'libgcc_s.so' \
    -exec rm -rf {} +
  rm -rf "${ROOT:?}"/usr/bin "${ROOT:?}"/usr/libexec "${ROOT:?}"/usr/share "${ROOT:?}"/usr/sbin \
    "${ROOT:?}"/sbin "${ROOT:?}"/var "${ROOT:?}"/etc "${ROOT:?}"/usr/lib/.build-id "${ROOT:?}"/usr/lib64/gconv

  for f in lib64/libc.so.6 usr/lib64/libc.so usr/include/stdio.h usr/include/linux/version.h; do
    [ -e "$ROOT/$f" ] || { echo "install.sh: $ARCH sysroot is missing $f" >&2; exit 1; }
  done
done

sha256sum "$MANIFEST" | cut -d' ' -f1 > "$DEST/MANIFEST_SHA256"
du -sh "$DEST"/x86_64 "$DEST"/aarch64
