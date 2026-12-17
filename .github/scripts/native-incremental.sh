#!/usr/bin/env bash
# RUSTC_WRAPPER for Linux ARM64 native builds. Cargo passes the compiler first.
set -euo pipefail

# The target crates rebuilt after editing turbopack-ecmascript's analyzer in
# the native binding build. Re-measure this set after changing crate boundaries;
# including every workspace crate would also increase every PR download.
crates=(
  turbopack_ecmascript turbopack_css turbopack_node turbopack_ecmascript_runtime
  turbopack_wasm turbopack_ecmascript_plugins turbopack_static turbopack
  turbopack_nodejs turbopack_browser next_core next_api next_build next_napi_bindings
)

case "$1" in
  --validate)
    for crate in "${crates[@]}"; do
      if ! compgen -G "$2/$crate/*/s-*/dep-graph.bin" >/dev/null; then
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

# Leave probes, host tools and all other crates on the existing cache path.
if [[ ${2:-} == --crate-name && " ${crates[*]} " == *" $3 "* && " $* " == *' --target aarch64-unknown-linux-gnu '* ]]; then
  exec "$@" -Cincremental="$RUNNER_TEMP/native-incremental/$3"
fi
if [[ -n ${NATIVE_FALLBACK_WRAPPER:-} ]]; then
  exec "$NATIVE_FALLBACK_WRAPPER" "$@"
fi
exec "$@"
