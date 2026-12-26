#!/usr/bin/env bash
# RUSTC_WRAPPER for Linux ARM64 native builds. Cargo passes the compiler first.
set -euo pipefail

# Crates whose rustc incremental state is seeded on canary pushes. Because PRs
# selectively fetch only dirty crates from the per-crate seed archive, adding
# high-fan-out crates here does not increase downloads for unrelated PRs.
crates=(
  turbopack_core next_custom_transforms
  turbopack_ecmascript turbopack_css turbopack_node turbopack_ecmascript_runtime
  turbopack_wasm turbopack_ecmascript_plugins turbopack_static turbopack
  turbopack_nodejs turbopack_browser next_core next_api next_build next_napi_bindings
)

case "${1:-}" in
  --crates)
    printf '%s\n' "${crates[@]}"
    exit 0
    ;;
  --validate)
    dir="${2:?missing incremental directory}"
    shift 2
    check=("$@")
    if [[ ${#check[@]} -eq 0 ]]; then
      check=("${crates[@]}")
    fi
    for crate in "${check[@]}"; do
      if ! compgen -G "$dir/$crate/*/s-*/dep-graph.bin" >/dev/null; then
        echo "Missing incremental state for $crate" >&2
        exit 1
      fi
    done
    exit 0
    ;;
  --clean)
    # A failed build may already have completed some incremental crates.
    args=()
    for crate in "${crates[@]}"; do args+=(-p "${crate//_/-}"); done
    exec cargo clean --profile release-with-assertions --target aarch64-unknown-linux-gnu "${args[@]}"
    ;;
esac

# Leave probes, host tools, and unchanged crates on the fallback cache path
# (sccache when available). On seed builds, populate state for every listed
# crate; on PR builds, only use -Cincremental for crates that were restored.
if [[ ${2:-} == --crate-name && " ${crates[*]} " == *" $3 "* && " $* " == *' --target aarch64-unknown-linux-gnu '* ]]; then
  if [[ ${NATIVE_SEED_BUILD:-} == true || -d "$RUNNER_TEMP/native-incremental/$3" ]]; then
    exec "$@" -Cincremental="$RUNNER_TEMP/native-incremental/$3"
  fi
fi
if [[ -n ${NATIVE_FALLBACK_WRAPPER:-} ]]; then
  exec "$NATIVE_FALLBACK_WRAPPER" "$@"
fi
exec "$@"
