#!/usr/bin/env bash
# RUSTC_WRAPPER for Linux ARM64 native builds. Cargo passes the compiler first.
set -eu

# Only these target libraries/cdylibs participate. Leave probes, build scripts,
# host tools and all other crates on the existing compiler/cache path.
if [[ ${2:-} == --crate-name && " $* " == *' --target aarch64-unknown-linux-gnu '* ]]; then
  case "$3" in
    turbopack_ecmascript|turbopack_css|turbopack_node|turbopack_ecmascript_runtime|\
    turbopack_wasm|turbopack_ecmascript_plugins|turbopack_static|turbopack|\
    turbopack_nodejs|turbopack_browser|next_core|next_api|next_build|next_napi_bindings)
      # Incremental rustc invocations cannot use sccache. Keep the directory
      # outside target so restoring it doesn't affect Cargo's freshness checks.
      exec "$@" -Cincremental="$RUNNER_TEMP/native-incremental/$3"
      ;;
  esac
fi

if [[ -n ${NATIVE_FALLBACK_WRAPPER:-} ]]; then
  exec "$NATIVE_FALLBACK_WRAPPER" "$@"
fi
exec "$@"
