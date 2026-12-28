#!/usr/bin/env bash
set -euo pipefail

# Runs Chromium-only Playwright test suites natively on Vercel CI's Ubuntu
# runner (`ci:os:ubuntu`) without pulling the multi-browser Playwright Docker
# image. The `vercel-ci-ubuntu` base image already preinstalls g++, make,
# python3, git, curl, tar, xz, and util-linux (taskset). When Turbo restores
# `.vercel-ci-cache/chromium-toolchains/linux-<arch>/` from
# `//#ci:prepare-chromium-toolchains:linux-x64`, Node, Go, and the Chromium
# headless shell + ffmpeg are validated against manifest/revisions and reused
# directly with no network downloads; otherwise each falls back to downloading
# on demand.

if [ $# -lt 2 ]; then
  echo "Usage: $0 <node-version> <command...>" >&2
  exit 1
fi

SETUP_START_S="$(date +%s)"
NODE_VER="$1"
shift

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

# shellcheck source=scripts/vercel-ci/chromium-toolchain-versions.sh
source "${REPO_ROOT}/scripts/vercel-ci/chromium-toolchain-versions.sh"

# Avoid VM hostname overriding `HOSTNAME: "::"` in test/lib/next-test-utils.ts.
unset HOSTNAME
git config --global --add safe.directory "$REPO_ROOT" || true
git config --global user.name "vercel-ci-bot" || true
git config --global user.email "infra+ci@vercel.com" || true
touch "${GITHUB_STEP_SUMMARY:-/tmp/github-step-summary.md}"

# Configure Node CA trust before any Node/npm/Playwright network calls (such as
# bootstrapping corepack under the pinned Node runtime).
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

TOOLCHAIN_CACHE="${REPO_ROOT}/.vercel-ci-cache/chromium-toolchains/linux-${NODE_ARCH}"
TOOLCHAIN_MANIFEST="${TOOLCHAIN_CACHE}/manifest.txt"
HAS_VALID_MANIFEST=0
if [ -f "$TOOLCHAIN_MANIFEST" ] \
  && grep -qxF "os=linux" "$TOOLCHAIN_MANIFEST" \
  && grep -qxF "arch=${NODE_ARCH}" "$TOOLCHAIN_MANIFEST"; then
  HAS_VALID_MANIFEST=1
fi

APT_STATUS_FILE="$(mktemp /tmp/vercel-ci-apt-status.XXXXXX)"
rm -f "$APT_STATUS_FILE"

# Capture host pnpm store path before switching PATH to the target Node version.
HOST_PNPM_STORE=""
if command -v pnpm >/dev/null 2>&1; then
  HOST_PNPM_STORE="$(pnpm store path 2>/dev/null | tail -n 1 || true)"
fi

# 1. Background: install only missing apt packages (tini for subreaper zombie
#    reaping, libnss3-tools for trust-ci-ca.sh, libnss-myhostname for
#    *.localhost DNS, and Ubuntu 24.04 Chromium headless-shell runtime libs
#    without xvfb/CJK font bloat). On Vercel CI, prefer the regional AWS EC2
#    Ubuntu mirror (much faster than default archive.ubuntu.com), always
#    restoring ubuntu.sources on exit and falling back to default sources on
#    failure.
DEPS_PID=""
(
  CANDIDATE_PKGS=()
  if ! command -v tini >/dev/null 2>&1; then
    CANDIDATE_PKGS+=(tini)
  fi
  if [ -n "${SSL_CERT_FILE:-}" ] && [ -f "${SSL_CERT_FILE}" ] && ! command -v certutil >/dev/null 2>&1; then
    CANDIDATE_PKGS+=(libnss3-tools)
  fi
  if [ "${VERCEL_CI_NEED_BUILD_TOOLS:-}" = "1" ] && { ! command -v gcc >/dev/null 2>&1 || ! command -v make >/dev/null 2>&1; }; then
    CANDIDATE_PKGS+=(build-essential)
  fi
  CANDIDATE_PKGS+=(libnss-myhostname)

  USE_PLAYWRIGHT_INSTALL_DEPS=0
  if [ -f /etc/os-release ] && grep -q '^VERSION_ID="24.04"' /etc/os-release; then
    CANDIDATE_PKGS+=(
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

  # Check all candidate packages in one dpkg-query invocation so pre-baked base
  # images skip apt-get completely.
  INSTALLED_PKGS="$(dpkg-query -W -f='${Package}\t${Status}\n' "${CANDIDATE_PKGS[@]}" 2>/dev/null \
    | awk -F'\t' '$2 == "install ok installed" { print $1 }' || true)"

  APT_PKGS=()
  for pkg in "${CANDIDATE_PKGS[@]}"; do
    if ! printf '%s\n' "$INSTALLED_PKGS" | grep -qxF "$pkg"; then
      APT_PKGS+=("$pkg")
    fi
  done

  # Propagate every command failure explicitly: callers invoke this under `if !`,
  # which disables Bash `errexit` inside the function body.
  run_apt_install() {
    $SUDO apt-get update -qq --error-on=any -o Acquire::Retries=2 -o Acquire::Languages=none || return 1
    if [ ${#APT_PKGS[@]} -gt 0 ]; then
      DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y -qq --no-install-recommends \
        -o Acquire::Retries=2 \
        -o Dpkg::Options::=--force-unsafe-io \
        "${APT_PKGS[@]}" >/dev/null || return 1
    fi
    if [ "$USE_PLAYWRIGHT_INSTALL_DEPS" = "1" ]; then
      DEBIAN_FRONTEND=noninteractive $SUDO env "PATH=$PATH" ./node_modules/.bin/playwright install-deps chromium >/dev/null || return 1
    fi
    return 0
  }

  APT_MODE="skipped"
  if [ ${#APT_PKGS[@]} -gt 0 ] || [ "$USE_PLAYWRIGHT_INSTALL_DEPS" = "1" ]; then
    UBUNTU_SOURCES="/etc/apt/sources.list.d/ubuntu.sources"
    APT_MIRROR="${VERCEL_CI_APT_MIRROR:-}"
    if [ -z "$APT_MIRROR" ] && [ "${VERCEL_CI:-}" = "1" ]; then
      APT_MIRROR="http://us-east-1.ec2.archive.ubuntu.com/ubuntu/"
    fi

    # Accept only credential-free http(s) URLs with safe path characters before
    # rewriting system apt sources.
    if [ -n "$APT_MIRROR" ] && ! [[ "$APT_MIRROR" =~ ^https?://[A-Za-z0-9._-]+(:[0-9]+)?/[A-Za-z0-9._/-]*$ ]]; then
      echo "Warning: ignoring invalid VERCEL_CI_APT_MIRROR override; using default Ubuntu mirrors" >&2
      APT_MIRROR=""
    fi

    if [ -n "$APT_MIRROR" ] && [ -f "$UBUNTU_SOURCES" ] && grep -Eq 'http://(archive|security)\.ubuntu\.com/ubuntu/?' "$UBUNTU_SOURCES"; then
      [[ "$APT_MIRROR" == */ ]] || APT_MIRROR="${APT_MIRROR}/"
      SOURCES_BACKUP="$(mktemp /tmp/vercel-ci-ubuntu-sources.XXXXXX)"
      cp "$UBUNTU_SOURCES" "$SOURCES_BACKUP"
      restore_ubuntu_sources() {
        if [ -f "$SOURCES_BACKUP" ]; then
          $SUDO cp "$SOURCES_BACKUP" "$UBUNTU_SOURCES" 2>/dev/null || true
          rm -f "$SOURCES_BACKUP"
        fi
      }
      trap restore_ubuntu_sources EXIT

      SOURCES_REWRITTEN="$(mktemp /tmp/vercel-ci-ubuntu-sources-rewritten.XXXXXX)"
      node -e '
        const fs = require("node:fs");
        const src = fs.readFileSync(process.argv[1], "utf8");
        const mirror = process.argv[2];
        const out = src.replace(/http:\/\/(?:archive|security)\.ubuntu\.com\/ubuntu\/?/g, () => mirror);
        fs.writeFileSync(process.argv[3], out);
      ' "$SOURCES_BACKUP" "$APT_MIRROR" "$SOURCES_REWRITTEN"
      $SUDO cp "$SOURCES_REWRITTEN" "$UBUNTU_SOURCES"
      rm -f "$SOURCES_REWRITTEN"

      if run_apt_install; then
        APT_MODE="mirror"
      else
        echo "Warning: apt install via configured EC2 mirror failed; retrying with default Ubuntu mirrors" >&2
        $SUDO cp "$SOURCES_BACKUP" "$UBUNTU_SOURCES"
        run_apt_install
        APT_MODE="fallback"
      fi
      restore_ubuntu_sources
      trap - EXIT
    else
      run_apt_install
      APT_MODE="default"
    fi
  fi

  printf '%s' "$APT_MODE" > "$APT_STATUS_FILE"

  if [ -f /etc/nsswitch.conf ] && ! grep -Eq '^hosts:.*\bmyhostname\b' /etc/nsswitch.conf; then
    $SUDO sed -i 's/^hosts:[[:space:]]*files/hosts: files myhostname/' /etc/nsswitch.conf
  fi
  # Some container environments bind-mount a CA file under RHEL's
  # /etc/pki/ca-trust/source/anchors/ even on Ubuntu, which tricks mkcert
  # (`next dev --experimental-https`) into writing its CA there and calling
  # RHEL-only `update-ca-trust extract`. Provide a shim that mirrors those
  # anchors into /usr/local/share/ca-certificates/ and runs Debian/Ubuntu's
  # `update-ca-certificates`.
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

# 2. Reuse Turbo-cached Chromium headless shell + ffmpeg when manifest and both
#    revisions match the installed `playwright-core/browsers.json`; otherwise
#    download in the background (overlapping DEPS_PID).
PW_PID=""
CHROMIUM_SOURCE="download"
CACHED_PW_DIR="${TOOLCHAIN_CACHE}/ms-playwright"
EXPECTED_PW_REVS="$(node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const pwDir = path.dirname(require.resolve("playwright/package.json", { paths: [process.argv[1]] }));
  const pwCoreDir = path.dirname(require.resolve("playwright-core/package.json", { paths: [pwDir] }));
  const data = JSON.parse(fs.readFileSync(path.join(pwCoreDir, "browsers.json"), "utf8"));
  const browsers = data.browsers || [];
  const arch = process.argv[2];
  const revFor = (name) => {
    const b = browsers.find((entry) => entry.name === name);
    if (!b) return "";
    const overrides = b.revisionOverrides || {};
    return String(overrides[`ubuntu24.04-${arch}`] || overrides[`linux-${arch}`] || b.revision || "");
  };
  process.stdout.write(`${revFor("chromium-headless-shell")}|${revFor("ffmpeg")}`);
' "${REPO_ROOT}" "${NODE_ARCH}" 2>/dev/null || true)"
IFS='|' read -r EXPECTED_CHROMIUM_REV EXPECTED_FFMPEG_REV <<< "$EXPECTED_PW_REVS"

HAS_CACHED_SHELL=0
if [ "$HAS_VALID_MANIFEST" = "1" ] && [ -n "${EXPECTED_CHROMIUM_REV:-}" ] \
  && [ -d "${CACHED_PW_DIR}/chromium_headless_shell-${EXPECTED_CHROMIUM_REV}" ] \
  && [ -n "$(find "${CACHED_PW_DIR}/chromium_headless_shell-${EXPECTED_CHROMIUM_REV}" -type f \( -name chrome-headless-shell -o -name headless_shell \) -executable -print -quit 2>/dev/null)" ]; then
  HAS_CACHED_SHELL=1
fi

HAS_CACHED_FFMPEG=0
if [ "$HAS_VALID_MANIFEST" = "1" ] && [ -n "${EXPECTED_FFMPEG_REV:-}" ] \
  && [ -d "${CACHED_PW_DIR}/ffmpeg-${EXPECTED_FFMPEG_REV}" ] \
  && [ -n "$(find "${CACHED_PW_DIR}/ffmpeg-${EXPECTED_FFMPEG_REV}" -type f \( -name 'ffmpeg-linux*' -o -name ffmpeg \) -executable -print -quit 2>/dev/null)" ]; then
  HAS_CACHED_FFMPEG=1
fi

if [ "$HAS_CACHED_SHELL" = "1" ] && [ "$HAS_CACHED_FFMPEG" = "1" ]; then
  export PLAYWRIGHT_BROWSERS_PATH="$CACHED_PW_DIR"
  CHROMIUM_SOURCE="cache"
else
  (
    ./node_modules/.bin/playwright install --only-shell chromium >/dev/null
  ) &
  PW_PID=$!
fi

# 3. Reuse Turbo-cached Go when manifest and version match; otherwise download
#    and SHA256-verify Go in the background using the shared helper.
GO_PID=""
GO_SOURCE="skipped"
GO_DIR="/tmp/vercel-ci-go"
CACHED_GO_BIN="${TOOLCHAIN_CACHE}/go/bin/go"
if [ "${VERCEL_CI_NEED_GO:-}" = "1" ]; then
  if command -v go >/dev/null 2>&1; then
    GO_SOURCE="host"
  elif [ "$HAS_VALID_MANIFEST" = "1" ] \
    && grep -qxF "go=${VERCEL_CI_GO_VERSION}" "$TOOLCHAIN_MANIFEST" \
    && [ -x "$CACHED_GO_BIN" ] \
    && "$CACHED_GO_BIN" version 2>/dev/null | grep -q "go${VERCEL_CI_GO_VERSION}"; then
    export PATH="${TOOLCHAIN_CACHE}/go/bin:$PATH"
    GO_SOURCE="cache"
  else
    GO_SOURCE="download"
    (
      rm -rf "$GO_DIR"
      download_verified_go "$GO_ARCH" "$GO_DIR"
    ) &
    GO_PID=$!
  fi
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

# 5. Foreground: switch to pinned Node version (reusing host Node when a
#    major-only version already matches, reusing Turbo-cached Node + Corepack
#    when manifest and exact version match, else downloading via the shared
#    SHA256-verified helper into /tmp).
CURRENT_NODE="$(node -v 2>/dev/null || true)"
NODE_SOURCE="host"
if [[ "$NODE_VER" != *.*.* ]] && [[ "$CURRENT_NODE" == "v${NODE_VER}."* ]]; then
  : # Host already satisfies the requested major Node version.
else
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

  CACHED_NODE_DIR="${TOOLCHAIN_CACHE}/node-${TARGET_VER}"
  if [ "$CURRENT_NODE" != "v${TARGET_VER}" ]; then
    if [ "$HAS_VALID_MANIFEST" = "1" ] \
      && grep -qxF "node=${TARGET_VER}" "$TOOLCHAIN_MANIFEST" \
      && grep -qxF "corepack=${VERCEL_CI_COREPACK_VERSION}" "$TOOLCHAIN_MANIFEST" \
      && [ -x "${CACHED_NODE_DIR}/bin/node" ] \
      && [ -x "${CACHED_NODE_DIR}/bin/pnpm" ] \
      && [ "$("${CACHED_NODE_DIR}/bin/node" -v 2>/dev/null || true)" = "v${TARGET_VER}" ]; then
      export PATH="${CACHED_NODE_DIR}/bin:$PATH"
      NODE_SOURCE="cache"
    else
      NODE_SOURCE="download"
      NODE_DIR="/tmp/vercel-ci-node-${TARGET_VER}"
      if [ ! -x "${NODE_DIR}/bin/node" ] \
        || [ ! -x "${NODE_DIR}/bin/pnpm" ] \
        || [ "$("${NODE_DIR}/bin/node" -v 2>/dev/null || true)" != "v${TARGET_VER}" ]; then
        rm -rf "$NODE_DIR"
        FALLBACK_NPM_CACHE="$(mktemp -d /tmp/vercel-ci-npm-cache.XXXXXX)"
        download_verified_node "$TARGET_VER" "$NODE_ARCH" "$NODE_DIR" "$FALLBACK_NPM_CACHE"
        rm -rf "$FALLBACK_NPM_CACHE"
      fi
      export PATH="${NODE_DIR}/bin:$PATH"
    fi
  fi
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

# 6. Background: overlap suite pre-warming (Go stdlib build cache on prod,
#    bundled docs on dev) with apt-get install (DEPS_PID) using otherwise idle
#    CPUs. Failures are non-fatal here; the suite script still checks and runs
#    its fallback path after setup if needed.
WARM_GO_PID=""
WARM_GOCACHE_DIR="${RUNNER_TEMP:-/tmp}/go-build-native-routes"
if [ "${VERCEL_CI_WARM_GO_CACHE:-}" = "1" ] && [ -z "$GO_PID" ] && command -v go >/dev/null 2>&1; then
  mkdir -p "$WARM_GOCACHE_DIR"
  (
    GITHUB_WORKSPACE="$REPO_ROOT" bash .github/actions/warm-go-build-cache/warm.sh "$WARM_GOCACHE_DIR"
  ) &
  WARM_GO_PID=$!
fi

DOCS_PID=""
if [ "${VERCEL_CI_NEED_DOCS:-}" = "1" ] && [ ! -d packages/next/dist/docs ]; then
  (
    pnpm turbo run next#build:docs
  ) &
  DOCS_PID=$!
fi

wait "$DEPS_PID"
if [ -n "$PW_PID" ]; then
  wait "$PW_PID"
fi
if [ -n "$GO_PID" ]; then
  wait "$GO_PID"
  export PATH="${GO_DIR}/bin:$PATH"
fi
if [ -n "$PNPM_STORE_PID" ]; then
  wait "$PNPM_STORE_PID"
  if [ -f "$PNPM_STORE_ENV_FILE" ]; then
    # shellcheck disable=SC1090
    source "$PNPM_STORE_ENV_FILE"
  fi
fi
if [ -n "$WARM_GO_PID" ]; then
  if wait "$WARM_GO_PID"; then
    export GOCACHE="$WARM_GOCACHE_DIR"
  else
    rm -rf "$WARM_GOCACHE_DIR"
  fi
fi
if [ -n "$DOCS_PID" ]; then
  if ! wait "$DOCS_PID"; then
    rm -rf packages/next/dist/docs
  fi
fi

APT_SOURCE="unknown"
if [ -f "$APT_STATUS_FILE" ]; then
  APT_SOURCE="$(cat "$APT_STATUS_FILE")"
  rm -f "$APT_STATUS_FILE"
fi
SETUP_ELAPSED_S="$(( $(date +%s) - SETUP_START_S ))"
echo "Chromium Ubuntu setup (${SETUP_ELAPSED_S}s): node=${NODE_SOURCE} go=${GO_SOURCE} chromium=${CHROMIUM_SOURCE} apt=${APT_SOURCE}"

# Keep mkcert (`next dev --experimental-https`) out of read-only bind-mounted
# system CA files by targeting Chromium's NSS trust store.
export TRUST_STORES="${TRUST_STORES:-nss}"

# Run under `tini -s` (Linux PR_SET_CHILD_SUBREAPER) so orphaned descendants
# (e.g. native Go route workers after next dev/start exits) are reaped promptly
# just like under Docker `--init` or systemd.
exec tini -s -- bash scripts/vercel-ci/trust-ci-ca.sh "$@"
