#!/usr/bin/env bash
set -euo pipefail

# Runs Chromium-only Playwright test suites natively on Vercel CI's Ubuntu
# runner (`ci:os:ubuntu`) without pulling the multi-browser Playwright Docker
# image. The `vercel-ci-ubuntu` base image already preinstalls g++, make,
# python3, git, curl, tar, xz, and util-linux (taskset), so setup only needs
# the requested Node version, Chromium headless shell + shared libs, optional
# Go, libnss-myhostname (for RFC 6761 *.localhost resolution), and a
# hardlink-compatible pnpm store.

if [ $# -lt 2 ]; then
  echo "Usage: $0 <node-version> <command...>" >&2
  exit 1
fi

NODE_VER="$1"
shift

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# Avoid VM hostname overriding `HOSTNAME: "::"` in test/lib/next-test-utils.ts.
unset HOSTNAME
git config --global --add safe.directory "$REPO_ROOT" || true
git config --global user.name "vercel-ci-bot" || true
git config --global user.email "infra+ci@vercel.com" || true
touch "${GITHUB_STEP_SUMMARY:-/tmp/github-step-summary.md}"

# Configure Node CA trust before any Node/npm/Playwright network calls (such as
# bootstrapping corepack@0.34.7 under the pinned Node 20.9.0 runtime).
if [ -z "${NODE_EXTRA_CA_CERTS:-}" ]; then
  if [ -n "${SSL_CERT_FILE:-}" ] && [ -f "${SSL_CERT_FILE}" ]; then
    export NODE_EXTRA_CA_CERTS="$SSL_CERT_FILE"
  elif [ -f /etc/ssl/certs/ca-certificates.crt ]; then
    export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
  fi
fi

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
fi

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64)
    NODE_ARCH=x64
    GO_ARCH=amd64
    ;;
  aarch64|arm64)
    NODE_ARCH=arm64
    GO_ARCH=arm64
    ;;
  *)
    echo "Unsupported arch: $ARCH" >&2
    exit 1
    ;;
esac

# Capture host pnpm store path before switching PATH to the target Node version.
HOST_PNPM_STORE=""
if command -v pnpm >/dev/null 2>&1; then
  HOST_PNPM_STORE="$(pnpm store path 2>/dev/null | tail -n 1 || true)"
fi

# 1. Background: install minimal apt packages (tini for subreaper zombie reaping,
#    libnss3-tools for trust-ci-ca.sh, libnss-myhostname for *.localhost DNS,
#    and the Chromium headless-shell runtime libs without xvfb/CJK font bloat).
DEPS_PID=""
(
  APT_PKGS=()
  if ! command -v tini >/dev/null 2>&1; then
    APT_PKGS+=(tini)
  fi
  if [ -n "${SSL_CERT_FILE:-}" ] && [ -f "${SSL_CERT_FILE}" ] && ! command -v certutil >/dev/null 2>&1; then
    APT_PKGS+=(libnss3-tools)
  fi
  if ! dpkg -s libnss-myhostname >/dev/null 2>&1; then
    APT_PKGS+=(libnss-myhostname)
  fi

  USE_PLAYWRIGHT_INSTALL_DEPS=0
  if [ -f /etc/os-release ] && grep -q '^VERSION_ID="24.04"' /etc/os-release; then
    APT_PKGS+=(
      fonts-liberation
      libasound2t64
      libatk-bridge2.0-0t64
      libatk1.0-0t64
      libatspi2.0-0t64
      libcairo2
      libcups2t64
      libdbus-1-3
      libdrm2
      libfontconfig1
      libfreetype6
      libgbm1
      libglib2.0-0t64
      libnspr4
      libnss3
      libpango-1.0-0
      libx11-6
      libxcb1
      libxcomposite1
      libxdamage1
      libxext6
      libxfixes3
      libxkbcommon0
      libxrandr2
    )
  else
    USE_PLAYWRIGHT_INSTALL_DEPS=1
  fi

  if [ ${#APT_PKGS[@]} -gt 0 ]; then
    $SUDO apt-get update -qq
    DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y -qq --no-install-recommends "${APT_PKGS[@]}" >/dev/null
  fi
  if [ "$USE_PLAYWRIGHT_INSTALL_DEPS" = "1" ]; then
    DEBIAN_FRONTEND=noninteractive $SUDO env "PATH=$PATH" ./node_modules/.bin/playwright install-deps chromium >/dev/null
  fi
  if [ -f /etc/nsswitch.conf ] && ! grep -Eq '^hosts:.*\bmyhostname\b' /etc/nsswitch.conf; then
    $SUDO sed -i 's/^hosts:[[:space:]]*files/hosts: files myhostname/' /etc/nsswitch.conf
  fi
  # Hive's CA hook bind-mounts a file under RHEL's /etc/pki/ca-trust/source/anchors/
  # even on Ubuntu, which tricks mkcert (`next dev --experimental-https`) into
  # writing its CA there and calling RHEL-only `update-ca-trust extract`. Provide
  # a shim that mirrors those anchors into /usr/local/share/ca-certificates/ and
  # runs Debian/Ubuntu's `update-ca-certificates`.
  if command -v update-ca-certificates >/dev/null 2>&1 && ! command -v update-ca-trust >/dev/null 2>&1 && [ -d /etc/pki/ca-trust/source/anchors ]; then
    $SUDO tee /usr/local/bin/update-ca-trust >/dev/null <<'SHIM'
#!/bin/sh
set -eu
for f in /etc/pki/ca-trust/source/anchors/*.pem; do
  [ -f "$f" ] || continue
  base="$(basename "$f" .pem)"
  dest="/usr/local/share/ca-certificates/${base}.crt"
  [ -e "$dest" ] && continue
  cp "$f" "$dest"
done
update-ca-certificates >/dev/null 2>&1 || true
SHIM
    $SUDO chmod 755 /usr/local/bin/update-ca-trust
  fi
) &
DEPS_PID=$!

# 2. Background: download Chromium headless shell (no apt-get, overlaps DEPS_PID).
PW_PID=""
(
  ./node_modules/.bin/playwright install --only-shell chromium >/dev/null
) &
PW_PID=$!

# 3. Background: download Go when requested.
GO_PID=""
GO_DIR="/tmp/vercel-ci-go"
if [ "${VERCEL_CI_NEED_GO:-}" = "1" ] && ! command -v go >/dev/null 2>&1; then
  (
    rm -rf "$GO_DIR"
    mkdir -p "$GO_DIR"
    curl --retry 3 -fsSL "https://go.dev/dl/go1.24.4.linux-${GO_ARCH}.tar.gz" \
      | tar -xz -C "$GO_DIR"
  ) &
  GO_PID=$!
fi

# 4. Background: ensure isolated test installs can hard-link from the pnpm store
#    instead of copying every package across filesystems.
PNPM_STORE_ENV_FILE="/tmp/vercel-ci-pnpm-store.env"
rm -f "$PNPM_STORE_ENV_FILE"
PNPM_STORE_PID=""
if [[ "$HOST_PNPM_STORE" = /* ]] && [ -d "$HOST_PNPM_STORE" ]; then
  (
    PROBE_SRC="$(mktemp "$HOST_PNPM_STORE/.hardlink-probe.XXXXXX")"
    PROBE_DIR="$(mktemp -d /tmp/pnpm-hardlink-probe.XXXXXX)"
    if ln "$PROBE_SRC" "$PROBE_DIR/link" 2>/dev/null; then
      rm -f "$PROBE_SRC"
      rm -rf "$PROBE_DIR"
      printf 'export pnpm_config_store_dir=%q\n' "$(dirname "$HOST_PNPM_STORE")" > "$PNPM_STORE_ENV_FILE"
    else
      rm -f "$PROBE_SRC"
      rm -rf "$PROBE_DIR"
      # /tmp and the pnpm store are on different filesystems. Copy the store to
      # /tmp/.pnpm-store (matching GHA's tmpfs optimization) when /tmp has >=4GiB
      # free; otherwise place isolated test dirs on the store's filesystem so
      # hard links still succeed without copying.
      TMP_AVAIL_KB="$(df -kP /tmp | awk 'NR==2 {print $4}')"
      if [ "${TMP_AVAIL_KB:-0}" -ge 4194304 ]; then
        FIXTURE_STORE="/tmp/.pnpm-store"
        rm -rf "$FIXTURE_STORE"
        mkdir -p "$FIXTURE_STORE"
        cp -a "$HOST_PNPM_STORE" "$FIXTURE_STORE/"
        printf 'export pnpm_config_store_dir=%q\n' "$FIXTURE_STORE" > "$PNPM_STORE_ENV_FILE"
      else
        SAME_FS_TMP="$(dirname "$(dirname "$HOST_PNPM_STORE")")/.next-test-tmp"
        mkdir -p "$SAME_FS_TMP"
        printf 'export pnpm_config_store_dir=%q\nexport NEXT_TEST_DIR=%q\n' \
          "$(dirname "$HOST_PNPM_STORE")" "$SAME_FS_TMP" > "$PNPM_STORE_ENV_FILE"
      fi
    fi
  ) &
  PNPM_STORE_PID=$!
fi

# 5. Foreground: install pinned Node version into /tmp (keeps host /usr/local intact).
TARGET_VER="$NODE_VER"
if [[ "$TARGET_VER" != *.*.* ]]; then
  TARGET_VER="$(curl --retry 3 -fsSL https://nodejs.org/dist/index.json | node -e '
    const major = process.argv[1];
    const releases = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const match = releases.find((r) => r.version.startsWith("v" + major + "."));
    if (!match) process.exit(1);
    process.stdout.write(match.version.slice(1));
  ' "$TARGET_VER")"
fi

CURRENT_NODE="$(node -v 2>/dev/null || true)"
if [ "$CURRENT_NODE" != "v${TARGET_VER}" ]; then
  NODE_DIR="/tmp/vercel-ci-node-${TARGET_VER}"
  if [ ! -x "${NODE_DIR}/bin/node" ]; then
    rm -rf "$NODE_DIR"
    mkdir -p "$NODE_DIR"
    curl --retry 3 -fsSL "https://nodejs.org/dist/v${TARGET_VER}/node-v${TARGET_VER}-linux-${NODE_ARCH}.tar.xz" \
      | tar -xJ -C "$NODE_DIR" --strip-components=1
  fi
  export PATH="${NODE_DIR}/bin:$PATH"
  # Install corepack@0.34.7 into the pinned Node prefix so `pnpm` lives under
  # /tmp/vercel-ci-node-.../bin (not node_modules/.bin, which base.ts strips).
  npm install -g corepack@0.34.7 >/dev/null 2>&1
  corepack enable
fi

# test/lib/next-modes/base.ts strips every PATH entry containing
# `node_modules/.bin` before spawning `pnpm next`. If `pnpm` is still only
# reachable via a `node_modules/.bin` directory (e.g. when the host Node
# version already matched TARGET_VER), expose it via a clean directory so
# isolated tests can still spawn `pnpm`.
PNPM_BIN="$(command -v pnpm || true)"
if [ -n "$PNPM_BIN" ]; then
  CLEAN_PATH="$(node -e '
    const path = require("path");
    process.stdout.write(
      (process.env.PATH || "")
        .split(path.delimiter)
        .filter((part) => !part.includes(path.join("node_modules", ".bin")))
        .join(path.delimiter)
    );
  ')"
  if ! PATH="$CLEAN_PATH" command -v pnpm >/dev/null 2>&1; then
    PNPM_BIN="$(node -e 'process.stdout.write(require("path").resolve(process.argv[1]))' "$PNPM_BIN")"
    mkdir -p /tmp/vercel-ci-bin
    cat > /tmp/vercel-ci-bin/pnpm <<EOF
#!/usr/bin/env bash
exec "$PNPM_BIN" "\$@"
EOF
    chmod +x /tmp/vercel-ci-bin/pnpm
    export PATH="/tmp/vercel-ci-bin:$PATH"
  fi
fi

wait "$DEPS_PID"
wait "$PW_PID"
if [ -n "$GO_PID" ]; then
  wait "$GO_PID"
  export PATH="${GO_DIR}/go/bin:$PATH"
fi
if [ -n "$PNPM_STORE_PID" ]; then
  wait "$PNPM_STORE_PID"
  if [ -f "$PNPM_STORE_ENV_FILE" ]; then
    # shellcheck disable=SC1090
    source "$PNPM_STORE_ENV_FILE"
  fi
fi

# Keep mkcert (`next dev --experimental-https`) out of Hive's read-only
# bind-mounted system CA files by targeting Chromium's NSS trust store.
export TRUST_STORES="${TRUST_STORES:-nss}"

# Run under `tini -s` (Linux PR_SET_CHILD_SUBREAPER) so orphaned descendants
# (e.g. native Go route workers after next dev/start exits) are reaped promptly
# just like under Docker `--init` or systemd.
exec tini -s -- bash scripts/vercel-ci/trust-ci-ca.sh "$@"
