# Shared pinned toolchain versions, SHA256 checksums, and verified download
# helpers sourced by `prepare-chromium-toolchains.sh` and
# `run-chromium-ubuntu.sh`.

VERCEL_CI_NODE_VERSION="20.9.0"
VERCEL_CI_NODE_SHA256_X64="f0919f092fbf74544438907fa083c21e76b2d7a4bc287f0607ada1553ef16f60"
VERCEL_CI_NODE_SHA256_ARM64="d2a7dbeeb274bfd16b579d2cafb92f673010df36c83a5b55de3916aad6806a6a"
VERCEL_CI_COREPACK_VERSION="0.34.7"

VERCEL_CI_GO_VERSION="1.24.13"
VERCEL_CI_GO_SHA256_AMD64="1fc94b57134d51669c72173ad5d49fd62afb0f1db9bf3f798fd98ee423f8d730"
VERCEL_CI_GO_SHA256_ARM64="74d97be1cc3a474129590c67ebf748a96e72d9f3a2b6fef3ed3275de591d49b3"

# Downloads, verifies (when pinned), and extracts Node into <dest_dir>, then
# installs Corepack with an isolated npm cache so the caller's global npm cache
# is never touched.
download_verified_node() {
  local target_ver="$1"
  local node_arch="$2"
  local dest_dir="$3"
  local npm_cache_dir="$4"
  local expected_sha=""

  if [ "$target_ver" = "$VERCEL_CI_NODE_VERSION" ]; then
    case "$node_arch" in
      x64) expected_sha="$VERCEL_CI_NODE_SHA256_X64" ;;
      arm64) expected_sha="$VERCEL_CI_NODE_SHA256_ARM64" ;;
      *) echo "Unsupported Node arch: $node_arch" >&2; return 1 ;;
    esac
  fi

  local archive
  archive="$(mktemp /tmp/vercel-ci-node.XXXXXX.tar.gz)"
  if ! curl --retry 3 -fsSL -o "$archive" \
    "https://nodejs.org/dist/v${target_ver}/node-v${target_ver}-linux-${node_arch}.tar.gz"; then
    rm -f "$archive"
    return 1
  fi
  if [ -n "$expected_sha" ]; then
    if ! printf '%s  %s\n' "$expected_sha" "$archive" | sha256sum --check --status; then
      rm -f "$archive"
      echo "SHA256 mismatch for node-v${target_ver}-linux-${node_arch}.tar.gz" >&2
      return 1
    fi
  fi

  mkdir -p "$dest_dir" "$npm_cache_dir"
  if ! tar -xzf "$archive" -C "$dest_dir" --strip-components=1; then
    rm -f "$archive"
    return 1
  fi
  rm -f "$archive"

  PATH="${dest_dir}/bin:${PATH}" \
    npm_config_cache="$npm_cache_dir" \
    npm install -g --prefix "$dest_dir" --no-fund --no-audit "corepack@${VERCEL_CI_COREPACK_VERSION}" >/dev/null || return 1
  PATH="${dest_dir}/bin:${PATH}" \
    "${dest_dir}/bin/corepack" enable --install-directory "${dest_dir}/bin" || return 1

  test "$("${dest_dir}/bin/node" -v)" = "v${target_ver}" || return 1
  PATH="${dest_dir}/bin:${PATH}" "${dest_dir}/bin/corepack" --version >/dev/null || return 1
  test -x "${dest_dir}/bin/pnpm" || return 1
}

# Downloads, SHA256-verifies, and extracts Go into <dest_dir>.
download_verified_go() {
  local go_arch="$1"
  local dest_dir="$2"
  local expected_sha=""

  case "$go_arch" in
    amd64) expected_sha="$VERCEL_CI_GO_SHA256_AMD64" ;;
    arm64) expected_sha="$VERCEL_CI_GO_SHA256_ARM64" ;;
    *) echo "Unsupported Go arch: $go_arch" >&2; return 1 ;;
  esac

  local archive
  archive="$(mktemp /tmp/vercel-ci-go.XXXXXX.tar.gz)"
  if ! curl --retry 3 -fsSL -o "$archive" \
    "https://go.dev/dl/go${VERCEL_CI_GO_VERSION}.linux-${go_arch}.tar.gz"; then
    rm -f "$archive"
    return 1
  fi
  if ! printf '%s  %s\n' "$expected_sha" "$archive" | sha256sum --check --status; then
    rm -f "$archive"
    echo "SHA256 mismatch for go${VERCEL_CI_GO_VERSION}.linux-${go_arch}.tar.gz" >&2
    return 1
  fi

  mkdir -p "$dest_dir"
  if ! tar -xzf "$archive" -C "$dest_dir" --strip-components=1; then
    rm -f "$archive"
    return 1
  fi
  rm -f "$archive"

  "${dest_dir}/bin/go" version | grep -q "go${VERCEL_CI_GO_VERSION}" || return 1
}
