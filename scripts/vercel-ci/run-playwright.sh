#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "Usage: $0 <node-version> <command...>" >&2
  exit 1
fi

NODE_VER="$1"
shift

REPO_ROOT="$(git rev-parse --show-toplevel)"
PW_VERSION="$(node -p 'require("./node_modules/playwright/package.json").version')"
IMAGE="${VERCEL_CI_PLAYWRIGHT_IMAGE:-mcr.microsoft.com/playwright:v${PW_VERSION}-noble}"

DOCKER_BIN="docker"
DOCKER_SUBCMD=("run")
if command -v vercel-ci-docker-run >/dev/null 2>&1; then
  DOCKER_BIN="vercel-ci-docker-run"
  DOCKER_SUBCMD=()
fi

ENV_ARGS=(
  --env CI
  --env NEXT_TELEMETRY_DISABLED
  --env NEXT_TEST_JOB
  --env NEXT_TEST_PREFER_OFFLINE
  --env NEXT_TEST_SKIP_SHARED_BROWSER
  --env NEXT_JUNIT_TEST_REPORT
  --env NEXT_TURBOPACK_IO_CONCURRENCY
  --env TEST_CONCURRENCY
  --env NEXT_TEST_WORKER_CPUS
  --env TURBO_TASKS_AVAILABLE_PARALLELISM
  --env TURBO_TOKEN
  --env TURBO_TEAM
  --env TURBO_API
  --env KV_REST_API_URL
  --env KV_REST_API_TOKEN
  --env BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA
  --env RUST_BACKTRACE
  --env NODE_OPTIONS
  --env GITHUB_STEP_SUMMARY
  --env __NEXT_NODE_NATIVE_TS_LOADER_ENABLED
  --env __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES
  --env VERCEL_CI
  --env VERCEL_CI_APT_MIRROR
  --env VERCEL_CI_NEED_GO
  --env VERCEL_CI_NEED_BUILD_TOOLS
  --env "VERCEL_CI_NODE_VERSION=$NODE_VER"
)

VOLUME_ARGS=(--volume "$REPO_ROOT:$REPO_ROOT")
if command -v pnpm >/dev/null 2>&1; then
  HOST_PNPM_STORE="$(pnpm store path 2>/dev/null | tail -n 1 || true)"
  if [[ "$HOST_PNPM_STORE" = /* ]] && [ -d "$HOST_PNPM_STORE" ]; then
    if [[ "$HOST_PNPM_STORE" != "$REPO_ROOT" && "$HOST_PNPM_STORE" != "$REPO_ROOT/"* ]]; then
      VOLUME_ARGS+=(--volume "$HOST_PNPM_STORE:$HOST_PNPM_STORE")
    fi
    ENV_ARGS+=(--env "pnpm_config_store_dir=$HOST_PNPM_STORE")
  fi
fi
HOST_COREPACK_HOME="${COREPACK_HOME:-${XDG_CACHE_HOME:-${HOME:-/root}/.cache}/node/corepack}"
if [[ "$HOST_COREPACK_HOME" = /* ]] && [ -d "$HOST_COREPACK_HOME" ]; then
  if [[ "$HOST_COREPACK_HOME" != "$REPO_ROOT" && "$HOST_COREPACK_HOME" != "$REPO_ROOT/"* ]]; then
    VOLUME_ARGS+=(--volume "$HOST_COREPACK_HOME:$HOST_COREPACK_HOME")
  fi
  ENV_ARGS+=(--env "COREPACK_HOME=$HOST_COREPACK_HOME")
fi

exec "$DOCKER_BIN" "${DOCKER_SUBCMD[@]}" \
  --rm --init --ipc=host --user root \
  "${VOLUME_ARGS[@]}" \
  --workdir "$REPO_ROOT" \
  "${ENV_ARGS[@]}" \
  "$IMAGE" \
  bash -euo pipefail -c '
    # Docker sets HOSTNAME to the container ID, which overrides the default
    # `HOSTNAME: "::"` in test/lib/next-test-utils.ts and causes standalone
    # servers to bind to the container bridge IP instead of loopback.
    unset HOSTNAME
    git config --global --add safe.directory "$PWD"
    touch "${GITHUB_STEP_SUMMARY:-/tmp/github-step-summary.md}"

    # Overlap independent apt-get installs (libnss3-tools for trust-ci-ca.sh,
    # libnss-myhostname for RFC 6761 *.localhost resolution inside Docker, and
    # optional build-essential for node-gyp native addon fixtures) and optional
    # Go download with Node + corepack setup.
    APT_PKGS=()
    if [ -n "${SSL_CERT_FILE:-}" ] && [ -f "${SSL_CERT_FILE}" ] && ! command -v certutil >/dev/null 2>&1; then
      APT_PKGS+=(libnss3-tools)
    fi
    if ! dpkg -s libnss-myhostname >/dev/null 2>&1; then
      APT_PKGS+=(libnss-myhostname)
    fi
    if [ "${VERCEL_CI_NEED_BUILD_TOOLS:-}" = "1" ] && { ! command -v make >/dev/null 2>&1 || ! command -v g++ >/dev/null 2>&1; }; then
      APT_PKGS+=(build-essential)
    fi

    APT_PID=""
    if [ ${#APT_PKGS[@]} -gt 0 ]; then
      (
        run_apt_install() {
          apt-get update -qq --error-on=any -o Acquire::Retries=2 -o Acquire::Languages=none || return 1
          DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
            -o Acquire::Retries=2 \
            -o Dpkg::Options::=--force-unsafe-io \
            "${APT_PKGS[@]}" >/dev/null || return 1
          return 0
        }

        UBUNTU_SOURCES="/etc/apt/sources.list.d/ubuntu.sources"
        APT_MIRROR=""
        if [ -n "${VERCEL_CI_APT_MIRROR+x}" ]; then
          APT_MIRROR="${VERCEL_CI_APT_MIRROR}"
        elif [ -n "${VERCEL_CI:-}" ]; then
          APT_MIRROR="http://us-east-1.ec2.archive.ubuntu.com/ubuntu/"
        fi
        if [ -n "$APT_MIRROR" ] && [[ ! "$APT_MIRROR" =~ ^https?://[A-Za-z0-9._:/-]+$ ]]; then
          echo "Warning: ignoring invalid VERCEL_CI_APT_MIRROR override; using default Ubuntu mirrors" >&2
          APT_MIRROR=""
        fi

        if [ -n "$APT_MIRROR" ] && [ -f "$UBUNTU_SOURCES" ] && grep -Eq "http://(archive|security)\.ubuntu\.com/ubuntu/?" "$UBUNTU_SOURCES"; then
          [[ "$APT_MIRROR" == */ ]] || APT_MIRROR="${APT_MIRROR}/"
          SOURCES_BACKUP="$(mktemp /tmp/vercel-ci-ubuntu-sources.XXXXXX)"
          cp "$UBUNTU_SOURCES" "$SOURCES_BACKUP"
          restore_ubuntu_sources() {
            if [ -f "$SOURCES_BACKUP" ]; then
              cp "$SOURCES_BACKUP" "$UBUNTU_SOURCES" 2>/dev/null || true
              rm -f "$SOURCES_BACKUP"
            fi
          }
          trap restore_ubuntu_sources EXIT

          SOURCES_REWRITTEN="$(mktemp /tmp/vercel-ci-ubuntu-sources-rewritten.XXXXXX)"
          sed -E "s#http://(archive|security)\.ubuntu\.com/ubuntu/?#${APT_MIRROR}#g" "$SOURCES_BACKUP" > "$SOURCES_REWRITTEN"
          cp "$SOURCES_REWRITTEN" "$UBUNTU_SOURCES"
          rm -f "$SOURCES_REWRITTEN"

          if ! run_apt_install; then
            echo "Warning: apt install via configured EC2 mirror failed; retrying with default Ubuntu mirrors" >&2
            cp "$SOURCES_BACKUP" "$UBUNTU_SOURCES"
            run_apt_install
          fi
          restore_ubuntu_sources
          trap - EXIT
        else
          run_apt_install
        fi
      ) &
      APT_PID=$!
    fi

    GO_PID=""
    if [ "${VERCEL_CI_NEED_GO:-}" = "1" ] && ! command -v go >/dev/null 2>&1; then
      ARCH="$(uname -m)"
      case "$ARCH" in
        x86_64) GO_ARCH=amd64 ;;
        aarch64|arm64) GO_ARCH=arm64 ;;
        *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
      esac
      (
        curl --retry 3 -fsSL "https://go.dev/dl/go1.24.4.linux-${GO_ARCH}.tar.gz" \
          | tar -xz -C /usr/local
      ) &
      GO_PID=$!
    fi

    CURRENT_NODE="$(node -v 2>/dev/null || true)"
    case "$CURRENT_NODE" in
      "v${VERCEL_CI_NODE_VERSION}"*) ;;
      *)
        ARCH="$(uname -m)"
        case "$ARCH" in
          x86_64) NODE_ARCH=x64 ;;
          aarch64|arm64) NODE_ARCH=arm64 ;;
          *) echo "Unsupported arch: $ARCH" >&2; exit 1 ;;
        esac
        TARGET_VER="$VERCEL_CI_NODE_VERSION"
        if [[ "$TARGET_VER" != *.*.* ]]; then
          if command -v node >/dev/null 2>&1; then
            TARGET_VER="$(curl --retry 3 -fsSL https://nodejs.org/dist/index.json | node -e "
              const major = process.argv[1];
              const releases = JSON.parse(require(\"fs\").readFileSync(0, \"utf8\"));
              const match = releases.find((r) => r.version.startsWith(\"v\" + major + \".\"));
              if (!match) process.exit(1);
              process.stdout.write(match.version.slice(1));
            " "$TARGET_VER")"
          else
            if [ -n "$APT_PID" ]; then
              wait "$APT_PID"
              APT_PID=""
            fi
            if ! command -v jq >/dev/null 2>&1; then
              apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends jq >/dev/null
            fi
            TARGET_VER="$(curl --retry 3 -fsSL https://nodejs.org/dist/index.json | jq -r "[.[] | select(.version | startswith(\"v${TARGET_VER}.\"))][0].version" | sed "s/^v//")"
          fi
        fi
        curl --retry 3 -fsSL "https://nodejs.org/dist/v${TARGET_VER}/node-v${TARGET_VER}-linux-${NODE_ARCH}.tar.gz" \
          | tar -xz -C /usr/local --strip-components=1
        ;;
    esac

    if [ "$(corepack --version 2>/dev/null || true)" != "0.34.7" ]; then
      npm install -g corepack@0.34.7 >/dev/null 2>&1
    fi
    corepack enable

    if [ -n "$APT_PID" ]; then
      wait "$APT_PID"
    fi
    if [ -f /etc/nsswitch.conf ] && ! grep -Eq "^hosts:.*\bmyhostname\b" /etc/nsswitch.conf; then
      sed -i "s/^hosts:[[:space:]]*files/hosts: files myhostname/" /etc/nsswitch.conf
    fi
    if [ -n "$GO_PID" ]; then
      wait "$GO_PID"
      export PATH="/usr/local/go/bin:$PATH"
    fi

    exec bash scripts/vercel-ci/trust-ci-ca.sh "$@"
  ' -- "$@"
