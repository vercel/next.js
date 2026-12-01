#!/usr/bin/env bash
# Installs a pinned cargo-binstall release and verifies its SHA-256.
#
# Replaces the upstream cargo-bins/cargo-binstall action, which always
# downloads `releases/latest` without a checksum and whose curl retries skip
# non-standard statuses such as GitHub's `618 jwt:expired`.
#
# To bump: change CARGO_BINSTALL_VERSION and refresh the digests with
#   gh api repos/cargo-bins/cargo-binstall/releases/tags/v<version> \
#     --jq '.assets[] | [.name, .digest] | @tsv'
set -euo pipefail

CARGO_BINSTALL_VERSION="1.29.0"

case "${RUNNER_OS:-$(uname -s)}" in
  Linux)
    case "$(uname -m)" in
      x86_64)
        asset="cargo-binstall-x86_64-unknown-linux-musl.tgz"
        sha256="c8e8f2b51819b8b58603d38419898a610b9e571182a3344afe5e728004c62609"
        ;;
      aarch64 | arm64)
        asset="cargo-binstall-aarch64-unknown-linux-musl.tgz"
        sha256="0c68315ba8b896fdcade22d1b570466a5c0f042bf16f7ca7f45a1cec6b47157f"
        ;;
      *)
        echo "::error::Unsupported Linux architecture: $(uname -m)"
        exit 1
        ;;
    esac
    ;;
  macOS | Darwin)
    asset="cargo-binstall-universal-apple-darwin.zip"
    sha256="21c6d8e7ae7e4c3101e4b919afb75dca4866119aae6df5cf533d085ceeb1b77d"
    ;;
  Windows)
    case "${RUNNER_ARCH:-X64}" in
      X64)
        asset="cargo-binstall-x86_64-pc-windows-msvc.zip"
        sha256="31ac80fa69a258bf7b763693af63273f2b5beb8b836427649f75b5d4a6b30a95"
        ;;
      ARM64)
        asset="cargo-binstall-aarch64-pc-windows-msvc.zip"
        sha256="0640cb34f07c066a4cd7583135012e97a3f62051062e226f5d3b619afb93f52c"
        ;;
      *)
        echo "::error::Unsupported Windows architecture: ${RUNNER_ARCH}"
        exit 1
        ;;
    esac
    ;;
  *)
    echo "::error::Unsupported OS: ${RUNNER_OS:-$(uname -s)}"
    exit 1
    ;;
esac

url="https://github.com/cargo-bins/cargo-binstall/releases/download/v${CARGO_BINSTALL_VERSION}/${asset}"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"

# `--retry-all-errors` is required: GitHub's release-asset CDN intermittently
# answers `618 jwt:expired` for the signed redirect, which plain `--retry` does
# not consider transient. Each retry restarts at github.com, which issues a
# fresh signed redirect.
curl --proto '=https' --tlsv1.2 -fsSL \
  --retry 5 --retry-all-errors --retry-delay 2 \
  --connect-timeout 20 --max-time 300 \
  -o "$asset" "$url"

if command -v sha256sum > /dev/null 2>&1; then
  actual="$(sha256sum "$asset" | cut -d' ' -f1)"
else
  actual="$(shasum -a 256 "$asset" | cut -d' ' -f1)"
fi
if [ "$actual" != "$sha256" ]; then
  echo "::error::Checksum mismatch for ${asset}: expected ${sha256}, got ${actual}"
  exit 1
fi

case "$asset" in
  *.tgz) tar -xzf "$asset" ;;
  *.zip)
    if [ "${RUNNER_OS:-}" = "Windows" ]; then
      powershell -NoProfile -NonInteractive -Command \
        "Expand-Archive -LiteralPath '$(cygpath -w "$tmp/$asset")' -DestinationPath '$(cygpath -w "$tmp")' -Force"
    else
      unzip -q "$asset"
    fi
    ;;
esac

# Install next to `cargo` so it is on PATH wherever rustup put the toolchain.
bin_dir="$(dirname "$(command -v cargo)")"
if [ -f cargo-binstall.exe ]; then
  mv -f cargo-binstall.exe "$bin_dir/"
else
  chmod +x cargo-binstall
  mv -f cargo-binstall "$bin_dir/"
fi

cargo binstall -V
