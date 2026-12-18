#!/usr/bin/env bash
# Fail if a Linux GNU native addon requires a glibc newer than we support.
#
# Usage: scripts/check-native-glibc.sh <path/to/next-swc.linux-*-gnu.node>
#
# Reads the ELF version-needed entries (`.gnu.version_r`, via `readelf -V`) of
# the given file, takes the highest `GLIBC_x.y[.z]` it references, and exits
# non-zero if that is newer than MAX_GLIBC_VERSION. Version definitions are
# ignored: only what the addon needs from the system's glibc matters.
# Non-numeric GLIBC needs (e.g. `GLIBC_ABI_DT_RELR`, which needs glibc 2.36,
# or `GLIBC_PRIVATE`) also fail, since their glibc minimum can't be compared.
#
# Used by scripts/docker-native-build.sh (fresh builds, CI and local) and by
# .github/workflows/build_and_deploy.yml (also covers native cache hits),
# together with scripts/check-native-linkage.sh, which covers the unversioned
# imports this check can't see.

set -euo pipefail

# The newest glibc symbol version a published Linux GNU addon may require.
# This is the single source of truth for the limit. 2.28 is the RHEL 8
# baseline that Node.js's official Linux builds target: an addon can't be
# useful on an older glibc than Node.js itself needs, and needing a newer one
# breaks systems Node.js runs on. The addons are linked against a glibc 2.28
# sysroot (scripts/glibc-sysroot/); this check catches anything that raises the
# requirement anyway (toolchain, image, sysroot or dependency changes).
# scripts/native-addon-glibc-runtime-test.sh reads this value and requires its
# runtime image to have exactly this glibc version.
MAX_GLIBC_VERSION=2.28

die() {
  echo "check-native-glibc: error: $*" >&2
  exit 1
}

[ "$#" -eq 1 ] || die "usage: $0 <path/to/addon.node>"
FILE=$1

[ -f "$FILE" ] || die "file not found: $FILE"
[ -r "$FILE" ] || die "file not readable: $FILE"

if ! VERSION_INFO=$(LC_ALL=C readelf -V -W "$FILE" 2>&1); then
  die "readelf -V failed for $FILE: $VERSION_INFO"
fi

# Only look at the "Version needs section '.gnu.version_r'" block. Entries in it
# look like `  0x00e0:   Name: GLIBC_2.29  Flags: none  Version: 8`.
ALL_NEEDED_GLIBC=$(
  printf '%s\n' "$VERSION_INFO" | awk '
    /^Version needs section/ { in_needs = 1; next }
    /^Version (definition|symbols) section/ { in_needs = 0 }
    in_needs {
      for (i = 1; i < NF; i++) {
        if ($i == "Name:" && $(i + 1) ~ /^GLIBC_/) print $(i + 1)
      }
    }
  ' | sort -u
)

[ -n "$ALL_NEEDED_GLIBC" ] ||
  die "no GLIBC version-needed entries found in $FILE (is it a glibc-linked ELF?)"

NEEDED_GLIBC=$(printf '%s\n' "$ALL_NEEDED_GLIBC" | grep -E '^GLIBC_[0-9]+(\.[0-9]+)+$' | sort -V || true)
OTHER_GLIBC=$(printf '%s\n' "$ALL_NEEDED_GLIBC" | grep -vE '^GLIBC_[0-9]+(\.[0-9]+)+$' || true)

if [ -n "$OTHER_GLIBC" ]; then
  {
    echo "check-native-glibc: FAIL: $FILE needs non-numeric glibc version(s): $(printf '%s\n' "$OTHER_GLIBC" | paste -sd ' ' -)"
    echo "Their glibc minimum can't be compared with the maximum allowed (GLIBC_$MAX_GLIBC_VERSION)."
    echo "For example, GLIBC_ABI_DT_RELR (from linking with -z pack-relative-relocs) needs glibc 2.36."
  } >&2
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "::error file=scripts/check-native-glibc.sh,title=glibc requirement too new::$(basename "$FILE") needs $(printf '%s\n' "$OTHER_GLIBC" | paste -sd ' ' -)"
  fi
  exit 1
fi

[ -n "$NEEDED_GLIBC" ] ||
  die "no numeric GLIBC version-needed entries found in $FILE"

HIGHEST=$(printf '%s\n' "$NEEDED_GLIBC" | tail -n 1)
HIGHEST_NUM=${HIGHEST#GLIBC_}

# The highest of (found, allowed) by version sort; if it is not the allowed
# maximum, the addon needs something newer.
LIMIT=$(printf '%s\n%s\n' "$HIGHEST_NUM" "$MAX_GLIBC_VERSION" | sort -V | tail -n 1)

if [ "$HIGHEST_NUM" != "$MAX_GLIBC_VERSION" ] && [ "$LIMIT" = "$HIGHEST_NUM" ]; then
  {
    echo "check-native-glibc: FAIL: $FILE requires $HIGHEST, but the maximum allowed is GLIBC_$MAX_GLIBC_VERSION."
    echo "Symbols requiring versions newer than GLIBC_$MAX_GLIBC_VERSION:"
    # Diagnostic only: imported (undefined) dynamic symbols bound to a too-new
    # GLIBC version.
    LC_ALL=C readelf --dyn-syms -W "$FILE" |
      awk '$7 == "UND"' |
      grep -oE '[^[:space:]]+@GLIBC_[0-9.]+' |
      sort -u |
      while IFS= read -r sym; do
        ver=${sym##*GLIBC_}
        newest=$(printf '%s\n%s\n' "$ver" "$MAX_GLIBC_VERSION" | sort -V | tail -n 1)
        if [ "$ver" != "$MAX_GLIBC_VERSION" ] && [ "$newest" = "$ver" ]; then
          echo "  $sym"
        fi
      done || true
    echo "A toolchain, image, sysroot or dependency change raised the glibc requirement."
    echo "Either avoid the newer symbols or raise MAX_GLIBC_VERSION in scripts/check-native-glibc.sh"
    echo "(raising it drops support for systems with an older glibc)."
  } >&2
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "::error file=scripts/check-native-glibc.sh,title=glibc requirement too new::$(basename "$FILE") requires $HIGHEST (max GLIBC_$MAX_GLIBC_VERSION)"
  fi
  exit 1
fi

echo "check-native-glibc: OK: $FILE requires at most $HIGHEST (max GLIBC_$MAX_GLIBC_VERSION)"
