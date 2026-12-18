#!/usr/bin/env bash

# Smoke-test target selection, Cargo/N-API flag forwarding, and archive checks
# for both Cargo layouts with stubbed tools. Also check which archive names and
# checksums the installer selects, without downloading LLVM or compiling Rust.

set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
release="$root/scripts/native-release.js"
installer="$root/scripts/install-native-llvm.sh"
llvm_version=$(<"$root/scripts/native-llvm-version.txt")
llvm_major=${llvm_version%%.*}
export TEST_PINNED_LLVM="$llvm_version"
mkdir -p "$tmp/bin" "$tmp/llvm"
export PATH="$tmp/bin:$PATH" LLVM_BIN_DIR="$tmp/llvm"
export CARGO_TARGET_DIR="$tmp/target" INVOCATION="$tmp/invocation"
unset RUSTFLAGS CARGO_ENCODED_RUSTFLAGS CARGO_BUILD_RUSTFLAGS CARGO_BUILD_TARGET CARGO_BUILD_TARGET_DIR RUSTC MACOSX_DEPLOYMENT_TARGET TARGET

cat > "$tmp/llvm/clang" <<'EOF'
#!/usr/bin/env bash
echo "clang version ${TEST_CLANG:-$TEST_PINNED_LLVM}"
EOF
cat > "$tmp/llvm/llvm-ar" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  t) echo bitcode.o ;;
  # Return LLVM's raw bitcode magic (BC c0 de) so `file` recognizes the
  # stub archive member. No real bitcode is needed to test the plumbing.
  p) printf '\x42\x43\xc0\xde\x00\x00\x00\x00' ;;
  *) exit 1 ;;
esac
EOF
ln -s clang "$tmp/llvm/clang++"
ln -s llvm-ar "$tmp/llvm/llvm-ranlib"
cat > "$tmp/bin/rustc" <<'EOF'
#!/usr/bin/env bash
echo "host: ${TEST_HOST:-x86_64-unknown-linux-gnu}"
echo "LLVM version: ${TEST_RUST_LLVM:-$TEST_PINNED_LLVM}"
EOF
cat > "$tmp/bin/napi" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$@" > "$INVOCATION"
[[ $PWD == */packages/next-swc ]]
if [[ -z ${TARGET:-} ]]; then exit; fi
suffix=${TARGET//-/_}
for key in "CC_$suffix" "CXX_$suffix" "AR_$suffix" "RANLIB_$suffix" "CFLAGS_$suffix" "CXXFLAGS_$suffix"; do
  printf '%s=%s\n' "$key" "${!key}" >> "$INVOCATION"
done
printf 'MACOSX_DEPLOYMENT_TARGET=%s\n' "${MACOSX_DEPLOYMENT_TARGET:-}" >> "$INVOCATION"
cd "$CARGO_TARGET_DIR"
for archive in mimalloc-sys/libmimalloc.a zstd-sys/libzstd.a ring/libring_core_mock.a; do
  package=${archive%/*}
  if [[ ${TEST_OLD_CARGO_LAYOUT:-} == 1 ]]; then
    package+=-mock
  else
    package+=/mock
  fi
  dir="$TARGET/release/build/$package/out"
  mkdir -p "$dir"
  touch "$dir/${archive##*/}"
done
EOF
chmod +x "$tmp/bin/"* "$tmp/llvm/clang" "$tmp/llvm/llvm-ar"
mkdir "$CARGO_TARGET_DIR"

policy_targets=(x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu aarch64-apple-darwin)
for target in "${policy_targets[@]}"; do
  [[ $(node "$release" --needs-llvm "$target") == true ]]
  [[ $(node "$release" --needs-llvm "$target" build-native-release-with-assertions) == false ]]
  [[ $(node "$release" --needs-llvm "$target" build-native) == false ]]
  suffix=${target//-/_}
  env "CFLAGS_$suffix=--existing-c" "CXXFLAGS_$suffix=--existing-cxx" \
    node "$release" --target "$target" -- --config extra.toml > "$tmp/build.log"
  grep -Fxq "$target" "$INVOCATION"
  grep -Fxq -- '--release' "$INVOCATION"
  grep -Fxq -- 'tracing/release_max_level_trace' "$INVOCATION"
  grep -Fxq -- 'extra.toml' "$INVOCATION"
  grep -Fxq "$root/.cargo/native-release.toml" "$INVOCATION"
  grep -Fxq "CC_$suffix=$LLVM_BIN_DIR/clang" "$INVOCATION"
  grep -Fxq "CXX_$suffix=$LLVM_BIN_DIR/clang++" "$INVOCATION"
  grep -Fxq "AR_$suffix=$LLVM_BIN_DIR/llvm-ar" "$INVOCATION"
  grep -Fxq "RANLIB_$suffix=$LLVM_BIN_DIR/llvm-ranlib" "$INVOCATION"
  grep -Fq "CFLAGS_$suffix=--existing-c -flto=thin" "$INVOCATION"
  grep -Fq "CXXFLAGS_$suffix=--existing-cxx -flto=thin" "$INVOCATION"
  grep -Fq 'Verified mimalloc: 1 bitcode member' "$tmp/build.log"
  if [[ $target == aarch64-apple-darwin ]]; then
    grep -Fxq 'MACOSX_DEPLOYMENT_TARGET=11.0' "$INVOCATION"
    grep -Fxq "CFLAGS_$suffix=--existing-c -flto=thin -mmacosx-version-min=11.0" "$INVOCATION"
  fi
done

[[ $(printf '%s\n' "${policy_targets[@]}" | sort) == \
  "$(sed -n 's/^\[target\.\(.*\)\]$/\1/p' "$root/.cargo/native-release.toml" | sort)" ]]

mkdir "$tmp/old-target"
TEST_OLD_CARGO_LAYOUT=1 CARGO_TARGET_DIR="$tmp/old-target" \
  node "$release" --target x86_64-unknown-linux-gnu > "$tmp/old-build.log"
for crate in mimalloc zstd ring; do
  grep -Fq "Verified $crate: 1 bitcode member" "$tmp/old-build.log"
done

# Use the full set of release triples declared by the package, not a hand-picked subset.
while IFS= read -r target; do
  if [[ $(node "$release" --needs-llvm "$target") == true ]]; then continue; fi
  LLVM_BIN_DIR= RUSTFLAGS=example node "$release" --target="$target"
  grep -Fxq "$target" "$INVOCATION"
  if grep -qE 'native-release\.toml|^CC_' "$INVOCATION"; then
    echo "Unexpected plugin LTO setup for $target" >&2
    exit 1
  fi
done < <(node -p 'require(process.argv[1]).napi.targets.join("\n")' "$root/packages/next-swc/package.json")

TEST_HOST=aarch64-apple-darwin node "$release" > /dev/null
grep -Fxq aarch64-apple-darwin "$INVOCATION"
CARGO_BUILD_TARGET=aarch64-unknown-linux-gnu node "$release" > /dev/null
grep -Fxq aarch64-unknown-linux-gnu "$INVOCATION"
node "$release" -- -t x86_64-unknown-linux-gnu -- --offline > /dev/null
grep -Fxq -- '--offline' "$INVOCATION"

assert_failure() {
  expected=$1
  shift
  if env "$@" node "$release" --target x86_64-unknown-linux-gnu > "$tmp/error" 2>&1; then
    echo "Expected release setup to fail: $expected" >&2
    exit 1
  fi
  grep -Fq "$expected" "$tmp/error"
}
assert_failure 'LLVM_BIN_DIR must point' LLVM_BIN_DIR=
assert_failure "Expected Clang $llvm_version" TEST_CLANG=0.0.0
assert_failure "Expected Clang $llvm_version" TEST_CLANG="$llvm_version.1"
assert_failure "cannot read Clang $llvm_major bitcode" TEST_RUST_LLVM="$((llvm_major - 1)).0.0"
for variable in RUSTFLAGS CARGO_ENCODED_RUSTFLAGS CARGO_BUILD_RUSTFLAGS; do
  assert_failure "Unset $variable" "$variable="
done

assert_installer_config() {
  local host=$1 expected_archive=$2 expected_sha=$3 output
  output=$(NATIVE_LLVM_HOST="$host" NATIVE_LLVM_PRINT_CONFIG=1 \
    "$installer" /unused)
  [[ $output == *"archive=$expected_archive"* ]]
  [[ $output == *"sha256=$expected_sha"* ]]
}
assert_installer_config Linux-x86_64 \
  "clang+llvm-$llvm_version-x86_64-linux-gnu-ubuntu-18.04.tar.xz" \
  54ec30358afcc9fb8aa74307db3046f5187f9fb89fb37064cdde906e062ebf36
assert_installer_config Linux-aarch64 \
  "clang+llvm-$llvm_version-aarch64-linux-gnu.tar.xz" \
  dcaa1bebbfbb86953fdfbdc7f938800229f75ad26c5c9375ef242edad737d999
assert_installer_config Darwin-arm64 \
  "clang+llvm-$llvm_version-arm64-apple-macos11.tar.xz" \
  4573b7f25f46d2a9c8882993f091c52f416c83271db6f5b213c93f0bd0346a10
if NATIVE_LLVM_HOST=Linux-ppc64le NATIVE_LLVM_PRINT_CONFIG=1 \
  "$installer" /unused >/dev/null 2>&1; then
  echo 'Expected unsupported LLVM build host to fail' >&2
  exit 1
fi

echo 'native release task and installer matrix passed'