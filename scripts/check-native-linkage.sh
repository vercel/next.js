#!/usr/bin/env bash
# Fail if a Linux GNU native addon depends on anything beyond glibc, libgcc_s
# and the N-API functions Node.js provides.
#
# Usage: scripts/check-native-linkage.sh <path/to/next-swc.linux-*-gnu.node>
#
# Complements scripts/check-native-glibc.sh, which only sees *versioned* glibc
# imports:
#   - Every undefined dynamic symbol that is neither WEAK nor versioned must be
#     listed in scripts/native-addon-allowed-imports.txt (the N-API functions).
#     An unversioned import escapes the glibc version check, e.g. a strong
#     `gettid` linked without a version fails to load on glibc < 2.30.
#   - Every DT_NEEDED entry must be one of the libraries below.
#
# Used by scripts/docker-native-build.sh and
# .github/workflows/build_and_deploy.yml (also covers native cache hits).

set -euo pipefail

ALLOWED_NEEDED=(
  libc.so.6
  libm.so.6
  libdl.so.2
  libpthread.so.0
  libgcc_s.so.1
  ld-linux-x86-64.so.2
  ld-linux-aarch64.so.1
)

die() {
  echo "check-native-linkage: error: $*" >&2
  exit 1
}

[ "$#" -eq 1 ] || die "usage: $0 <path/to/addon.node>"
FILE=$1
[ -f "$FILE" ] || die "file not found: $FILE"

ALLOWLIST="$(cd "$(dirname "$0")" && pwd)/native-addon-allowed-imports.txt"
[ -f "$ALLOWLIST" ] || die "allowlist not found: $ALLOWLIST"

if ! DYNAMIC=$(LC_ALL=C readelf -d -W "$FILE" 2>&1); then
  die "readelf -d failed for $FILE: $DYNAMIC"
fi
if ! DYNSYMS=$(LC_ALL=C readelf --dyn-syms -W "$FILE" 2>&1); then
  die "readelf --dyn-syms failed for $FILE: $DYNSYMS"
fi

NEEDED=$(printf '%s\n' "$DYNAMIC" | sed -n 's/.*(NEEDED).*\[\(.*\)\]$/\1/p')
[ -n "$NEEDED" ] || die "no DT_NEEDED entries found in $FILE (is it a dynamically linked ELF?)"

# Symbol table rows: Num: Value Size Type Bind Vis Ndx Name. Undefined imports
# have Ndx UND; versioned ones are printed as name@VERSION (with a suffix).
UNVERSIONED=$(
  printf '%s\n' "$DYNSYMS" |
    awk '$7 == "UND" && $5 != "WEAK" && $8 != "" && $8 !~ /@/ { print $8 }' |
    sort -u
)
ALLOWED_IMPORTS=$(grep -vE '^[[:space:]]*(#|$)' "$ALLOWLIST" | sort -u)

BAD_NEEDED=()
while IFS= read -r lib; do
  ok=0
  for allowed in "${ALLOWED_NEEDED[@]}"; do
    [ "$lib" = "$allowed" ] && ok=1 && break
  done
  [ "$ok" = 1 ] || BAD_NEEDED+=("$lib")
done <<< "$NEEDED"

BAD_IMPORTS=$(comm -23 <(printf '%s\n' "$UNVERSIONED" | sed '/^$/d') <(printf '%s\n' "$ALLOWED_IMPORTS"))

FAIL=0
if [ "${#BAD_NEEDED[@]}" -gt 0 ]; then
  FAIL=1
  {
    echo "check-native-linkage: FAIL: $FILE depends on unexpected libraries: ${BAD_NEEDED[*]}"
    echo "Allowed: ${ALLOWED_NEEDED[*]} (see scripts/check-native-linkage.sh)."
  } >&2
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "::error file=scripts/check-native-linkage.sh,title=Unexpected native addon dependency::$(basename "$FILE") needs ${BAD_NEEDED[*]}"
  fi
fi
if [ -n "$BAD_IMPORTS" ]; then
  FAIL=1
  {
    echo "check-native-linkage: FAIL: $FILE imports unversioned, non-WEAK symbols that aren't allowed:"
    printf '%s\n' "$BAD_IMPORTS" | sed 's/^/  /'
    echo "Such imports bypass the glibc version check. If it's an N-API function, add it to"
    echo "scripts/native-addon-allowed-imports.txt; otherwise find where it's linked from."
  } >&2
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    echo "::error file=scripts/check-native-linkage.sh,title=Unexpected native addon import::$(basename "$FILE") imports $(printf '%s\n' "$BAD_IMPORTS" | paste -sd ' ' -)"
  fi
fi
[ "$FAIL" = 0 ] || exit 1

echo "check-native-linkage: OK: $FILE needs only $(printf '%s\n' "$NEEDED" | paste -sd ' ' -); $(printf '%s\n' "$UNVERSIONED" | sed '/^$/d' | wc -l | tr -d ' ') unversioned imports, all allowlisted"
