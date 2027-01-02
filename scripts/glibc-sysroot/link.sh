#!/usr/bin/env bash
# Linker wrapper for Linux GNU native addon builds (see docker-native-build.sh).
#
# Runs clang with the given arguments (rustc's linker invocation) plus
# -Wl,--dependency-file, so lld lists every file it read for this link. For
# shared libraries (the .node addon) it then checks with
# scripts/check-native-link-inputs.sh that every C runtime input came from the
# --sysroot passed on the command line, and fails the link otherwise. Doing it
# inside the link ties the check to exactly the artifact being produced, so a
# later cargo run that reuses that artifact doesn't need to recheck it.

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)

SYSROOT=
SHARED=0
OUTPUT=
PREV=
for arg in "$@"; do
  case "$arg" in
    --sysroot=*) SYSROOT=${arg#--sysroot=} ;;
    -shared) SHARED=1 ;;
  esac
  [ "$PREV" = -o ] && OUTPUT=$arg
  PREV=$arg
done

DEPFILE=$(mktemp "${TMPDIR:-/tmp}/next-swc-link-inputs.XXXXXX")
trap 'rm -f "$DEPFILE"' EXIT

clang "$@" "-Wl,--dependency-file=$DEPFILE"

if [ "$SHARED" = 1 ]; then
  if [ -z "$SYSROOT" ] ||
    ! bash "$SCRIPT_DIR/../check-native-link-inputs.sh" "$DEPFILE" "$SYSROOT"; then
    [ -z "$SYSROOT" ] && echo "glibc-sysroot/link.sh: no --sysroot in the link command" >&2
    # Don't leave a library behind that failed the check.
    [ -n "$OUTPUT" ] && rm -f "$OUTPUT"
    exit 1
  fi
fi
