#!/usr/bin/env bash
# Fail if a Linux GNU native addon was linked against anything outside its
# glibc target sysroot (e.g. the build host's own glibc).
#
# Usage: scripts/check-native-link-inputs.sh <linker-depfile> <sysroot>
#
# <linker-depfile> is written by lld's --dependency-file option (set up by
# scripts/glibc-sysroot/link.sh) and lists every file the linker read. The
# check fails if:
#   - a C runtime input (crt*.o, libc, libm, libpthread, libdl, librt, libutil,
#     libgcc*, ld-linux*) doesn't come from <sysroot>, or
#   - any input comes from the host's system directories (/usr, /lib, /lib64)
#     outside <sysroot>, or
#   - libc.so.6 wasn't read from <sysroot> at all (i.e. the check saw nothing).

set -euo pipefail

die() {
  echo "check-native-link-inputs: error: $*" >&2
  exit 1
}

[ "$#" -eq 2 ] || die "usage: $0 <linker-depfile> <sysroot>"
DEPFILE=$1
[ -f "$DEPFILE" ] || die "linker dependency file not found: $DEPFILE"
[ -d "$2" ] || die "sysroot not found: $2"
SYSROOT=$(realpath "$2")

# Make-style depfile: "out: in1 in2 \" lines, then one "in:" line per input.
INPUTS=$(
  tr '[:blank:]' '\n' < "$DEPFILE" |
    sed -e 's/\\$//' -e 's/:$//' |
    grep '^/' |
    sort -u
)
[ -n "$INPUTS" ] || die "no inputs found in $DEPFILE"

BAD=()
FOUND_LIBC=0
while IFS= read -r f; do
  # Classify by the name the linker used (e.g. libc.so.6), but compare the
  # location after resolving symlinks and ../ (so a symlink into the host's
  # /usr can't pass as a sysroot path).
  base=${f##*/}
  real=$(realpath -m "$f")
  in_sysroot=0
  case "$real" in "$SYSROOT"/*) in_sysroot=1 ;; esac
  if [ "$in_sysroot" = 1 ]; then
    [ "$base" = libc.so.6 ] && FOUND_LIBC=1
    continue
  fi
  case "$base" in
    crt*.o | ld-linux*.so* | \
      libc.so* | libc.a | libc_nonshared.a | libm.so* | libm.a | libmvec* | \
      libpthread* | libdl.so* | libdl.a | librt.so* | librt.a | libutil.so* | libutil.a | \
      libgcc.a | libgcc_eh.a | libgcc_s.so*)
      BAD+=("$f")
      continue
      ;;
  esac
  case "$real" in
    /usr/* | /lib/* | /lib64/*) BAD+=("$f") ;;
  esac
done <<< "$INPUTS"

if [ "${#BAD[@]}" -gt 0 ]; then
  {
    echo "check-native-link-inputs: FAIL: the linker read files from outside the sysroot $SYSROOT:"
    printf '  %s\n' "${BAD[@]}"
    echo "The addon must only link against the glibc target sysroot (see scripts/glibc-sysroot/link.sh)."
  } >&2
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "::error file=scripts/check-native-link-inputs.sh,title=Native addon linked against host libraries::${BAD[*]}"
  fi
  exit 1
fi

[ "$FOUND_LIBC" = 1 ] || die "libc.so.6 was not read from $SYSROOT according to $DEPFILE"

echo "check-native-link-inputs: OK: all $(printf '%s\n' "$INPUTS" | wc -l | tr -d ' ') linker inputs are from $SYSROOT or the Rust build ($DEPFILE)"
