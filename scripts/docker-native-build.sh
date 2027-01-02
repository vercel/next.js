#!/usr/bin/env bash
# Inner build script run inside the next-swc-builder docker container.
#
# All toolchains (clang, lld, musl sysroots, node, rust, napi-cli,
# cargo-rustflags) are pre-installed in the image.
#
# Cargo merges the cross-compilation overrides below with .cargo/config.toml.
# Only musl needs an explicit RUSTFLAGS list (see the N-API workaround below).
#
# Expected env vars (set by CI or docker-native-build.js):
#   TARGET     - Rust target triple (e.g. x86_64-unknown-linux-gnu)
#   ABI        - Target ABI (gnu or musl)
#   ARCH       - Target architecture (x86_64 or aarch64)
#   BUILD_TASK - Cargo/napi build task name (default: build-native-release)

set -xeo pipefail

# /build is bind-mounted from the host with a uid that differs from the
# container's root user; mark it safe so vergen's `git rev-parse` works.
git config --global --add safe.directory /build

BUILD_TASK="${BUILD_TASK:-build-native-release}"

# Node.js (installed via nodesource) is used only as a build tool (runs
# npm/napi-cli). The output .node shared library's linking is determined
# by cargo's --target, not the node binary.

# --- Cargo linker settings ---
# We use `linker=clang` + `linker-flavor=gnu-lld-cc` rather than
# `linker=rust-lld` directly. The actual linker is rust-lld in both
# cases, but clang acts as the driver: it handles finding crt files
# (crti.o, crtbeginS.o), libc, and libgcc, and translates --target /
# --sysroot into the correct library search paths.
#
# These are merged with .cargo/config.toml (cfg(true) base flags, musl
# crt-static, etc.) so we don't duplicate them here.
CROSS_FLAGS="-Clinker=clang -Clinker-flavor=gnu-lld-cc -Clink-arg=-Wl,--icf=all"

# --- glibc target sysroot (GNU targets) ---
# GNU targets, native and cross alike, compile and link against a glibc 2.28
# sysroot (AlmaLinux 8 packages, installed into the image from
# scripts/glibc-sysroot/manifest.txt), never against the build host's /usr. So
# the glibc the addon needs doesn't depend on the image's (newer) glibc. clang
# takes libc, headers and the CRT objects/libgcc from there via --sysroot and
# --gcc-toolchain.
#
# The sysroot's manifest hash goes into the Cargo rustflags (as a cfg) and
# CFLAGS (as a define), so cargo's fingerprints and compiler caches never reuse
# objects built against a different sysroot.
#
# The GNU targets link through scripts/glibc-sysroot/link.sh, a clang wrapper
# that makes lld list every file it read and fails the addon link unless all C
# runtime inputs came from the sysroot (check-native-link-inputs.sh). Its
# output shows up as `linker stdout` warnings via -Wlinker-messages, as does
# --trace-symbol=gettid, which logs where gettid is referenced from (std's weak
# reference: it must stay WEAK and unversioned, see check-native-linkage.sh).
if [ "$ABI" = "gnu" ]; then
  GLIBC_SYSROOT="/opt/glibc-sysroot/${ARCH}"
  if [ ! -f "$GLIBC_SYSROOT/lib64/libc.so.6" ] || [ ! -f /opt/glibc-sysroot/MANIFEST_SHA256 ]; then
    echo "glibc sysroot not found at $GLIBC_SYSROOT; rebuild the next-swc-builder image"
    exit 1
  fi
  GLIBC_SYSROOT_ID=$(cut -c1-16 /opt/glibc-sysroot/MANIFEST_SHA256)
  CROSS_FLAGS="${CROSS_FLAGS/-Clinker=clang/-Clinker=$PWD/scripts/glibc-sysroot/link.sh}"
  CROSS_FLAGS="$CROSS_FLAGS -Clink-arg=--target=${ARCH}-linux-gnu -Clink-arg=--sysroot=${GLIBC_SYSROOT} -Clink-arg=--gcc-toolchain=${GLIBC_SYSROOT}/usr"
  CROSS_FLAGS="$CROSS_FLAGS -Clink-arg=-Wl,--trace-symbol=gettid -Wlinker-messages"
  CROSS_FLAGS="$CROSS_FLAGS --cfg=next_glibc_sysroot_${GLIBC_SYSROOT_ID} --check-cfg=cfg(next_glibc_sysroot_${GLIBC_SYSROOT_ID})"
fi

case "$TARGET" in
  x86_64-unknown-linux-gnu | aarch64-unknown-linux-gnu) ;;
  x86_64-unknown-linux-musl)
    CROSS_FLAGS="$CROSS_FLAGS -Clink-arg=--target=x86_64-linux-musl -Clink-arg=--sysroot=/opt/x86_64-linux-musl-cross/x86_64-linux-musl -Clink-arg=--gcc-toolchain=/opt/x86_64-linux-musl-cross" ;;
  aarch64-unknown-linux-musl)
    CROSS_FLAGS="$CROSS_FLAGS -Clink-arg=--target=aarch64-linux-musl -Clink-arg=--sysroot=/opt/aarch64-linux-musl-cross/aarch64-linux-musl -Clink-arg=--gcc-toolchain=/opt/aarch64-linux-musl-cross" ;;
  *) echo "Unknown target: $TARGET"; exit 1 ;;
esac

# Build the --config argument as a TOML inline value
CROSS_RUSTFLAGS="[$(echo "$CROSS_FLAGS" | sed 's/\([^ ]*\)/"\1"/g; s/ /, /g')]"
CARGO_ARGS=()
if [[ "$ABI" == musl ]]; then
  CROSS_CONFIG="target.${TARGET}.rustflags=${CROSS_RUSTFLAGS}"
  # N-API CLI synthesizes RUSTFLAGS on musl, which masks Cargo config flags.
  # Pre-merge them so its -crt-static setting doesn't discard the rest.
  RUSTFLAGS=$(cargo rustflags --target "$TARGET" --config "$CROSS_CONFIG")
  export RUSTFLAGS
else
  for variable in RUSTFLAGS CARGO_ENCODED_RUSTFLAGS CARGO_BUILD_RUSTFLAGS; do
    if [[ -v "$variable" ]]; then
      echo "Unset $variable before building; it can override the Docker linker settings" >&2
      exit 1
    fi
  done
  # Cargo probes target-triple flags before loading cfg(...) flags. Keep the
  # unstable linker flavor in a cfg table so it sees the base -Zunstable-options.
  CROSS_CONFIG="target.'cfg(all(target_os = \"linux\", target_env = \"gnu\"))'.rustflags=${CROSS_RUSTFLAGS}"
  CARGO_ARGS=(-- --config "$CROSS_CONFIG")
fi

# --- rust-lld symlink ---
# rustc's gcc-ld/ dir has ld.lld but no 'ld' shim. gnu-lld-cc passes
# -B<gcc-ld-dir> to clang, which looks for 'ld' there.
SYSROOT=$(rustc --print sysroot)
GCC_LD="$SYSROOT/lib/rustlib/${TARGET}/bin/gcc-ld"
if [ -d "$GCC_LD" ] && [ ! -e "$GCC_LD/ld" ]; then
  ln -sf ../rust-lld "$GCC_LD/ld"
fi

# --- CC/CXX for build scripts (jemalloc, ring, etc.) ---
TARGET_US=$(echo "$TARGET" | tr '-' '_')
unset "CC_${TARGET_US}" "CXX_${TARGET_US}" "CFLAGS_${TARGET_US}" "CXXFLAGS_${TARGET_US}"

export "CC_${TARGET_US}=clang"
export "CXX_${TARGET_US}=clang++"

case "$TARGET" in
  x86_64-unknown-linux-gnu | aarch64-unknown-linux-gnu)
    GNU_CFLAGS="--target=${ARCH}-linux-gnu --sysroot=${GLIBC_SYSROOT} --gcc-toolchain=${GLIBC_SYSROOT}/usr -DNEXT_GLIBC_SYSROOT_ID=${GLIBC_SYSROOT_ID}"
    export "CFLAGS_${TARGET_US}=${GNU_CFLAGS}"
    export "CXXFLAGS_${TARGET_US}=${GNU_CFLAGS}" ;;
  x86_64-unknown-linux-musl)
    export "CFLAGS_${TARGET_US}=--target=x86_64-linux-musl --sysroot=/opt/x86_64-linux-musl-cross/x86_64-linux-musl --gcc-toolchain=/opt/x86_64-linux-musl-cross" ;;
  aarch64-unknown-linux-musl)
    export "CFLAGS_${TARGET_US}=--target=aarch64-linux-musl --sysroot=/opt/aarch64-linux-musl-cross/aarch64-linux-musl --gcc-toolchain=/opt/aarch64-linux-musl-cross" ;;
esac

export LLVM_BIN_DIR="${NATIVE_LLVM_BIN:-/opt/native-llvm/bin}"

# aarch64 needs larger page size for jemalloc
if [ "$ARCH" = "aarch64" ]; then
  export JEMALLOC_SYS_WITH_LG_PAGE=16
fi

# Verify sccache is available if RUSTC_WRAPPER is set to it.
# Cached docker images may not have sccache installed yet.
if [ "${RUSTC_WRAPPER:-}" = "sccache" ] && ! command -v sccache &>/dev/null; then
  echo "WARNING: RUSTC_WRAPPER=sccache but sccache not found — disabling"
  unset RUSTC_WRAPPER
fi

echo "--- Build environment ---"
node -v
rustc --version
echo "Target: $TARGET"
echo "Cargo linker configuration: $CROSS_CONFIG"
echo "RUSTC_WRAPPER: ${RUSTC_WRAPPER:-<unset>}"
echo "-------------------------"

# The napi output file for this target. native/ can also hold other targets'
# .node files (the local wrapper keeps them), so only touch this one.
case "$TARGET" in
  x86_64-unknown-linux-gnu) NODE_FILE=native/next-swc.linux-x64-gnu.node ;;
  aarch64-unknown-linux-gnu) NODE_FILE=native/next-swc.linux-arm64-gnu.node ;;
  x86_64-unknown-linux-musl) NODE_FILE=native/next-swc.linux-x64-musl.node ;;
  aarch64-unknown-linux-musl) NODE_FILE=native/next-swc.linux-arm64-musl.node ;;
esac

rustup target add "$TARGET"
cd packages/next-swc
npm run "$BUILD_TASK" -- --target "$TARGET" "${CARGO_ARGS[@]}"
if [ ! -f "$NODE_FILE" ]; then
  echo "Expected build output not found: packages/next-swc/$NODE_FILE"
  exit 1
fi
llvm-strip -x "$NODE_FILE"

# Show sccache stats if available
if command -v sccache &>/dev/null; then
  echo "--- sccache stats ---"
  sccache --show-stats || true
fi

# Post-build verification
echo "--- Dynamic libraries ---"
readelf -d "$NODE_FILE" | grep NEEDED

case "$ABI" in
  gnu)
    echo "--- GLIBC symbols by version ---"
    objdump -T "$NODE_FILE" \
      | grep 'GLIBC_' \
      | sed 's/.*\(GLIBC_[^ ]*\) \+/\1 /' \
      | sort -t. -k2,2n -k3,3n \
      | awk '{vers[$1] = vers[$1] ? vers[$1] ", " $2 : $2} END {for (v in vers) print v ": " vers[v]}' \
      | sort -t. -k2,2n -k3,3n

    # Fail if the addon needs a newer glibc than we support. The limit lives in
    # scripts/check-native-glibc.sh (MAX_GLIBC_VERSION).
    echo "--- GLIBC version check ---"
    bash ../../scripts/check-native-glibc.sh "$NODE_FILE"

    # Fail on dependencies or unversioned imports that bypass the version check.
    # (Link inputs were already checked during the link, see link.sh.)
    echo "--- Linkage check ---"
    bash ../../scripts/check-native-linkage.sh "$NODE_FILE"
    ;;
esac
