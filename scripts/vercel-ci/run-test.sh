#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "Usage: $0 <unit|next-config-ts-native-ts|firefox-safari|switchyard-prod|cache-components-dev|cache-components-prod|turbopack-dev|turbopack-prod> <node-version> [args...]" >&2
  exit 1
fi

SUITE="$1"
NODE_VER="$2"
shift 2
REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

export CI="${CI:-true}"
export NEXT_TELEMETRY_DISABLED=1
export NEXT_TEST_JOB=1
export NEXT_TEST_PREFER_OFFLINE=1
export NEXT_JUNIT_TEST_REPORT=true
export NEXT_TURBOPACK_IO_CONCURRENCY=64
export NEXT_TEST_WORKER_CPUS="${NEXT_TEST_WORKER_CPUS:-4}"
HOST_CPUS="$(nproc 2>/dev/null || echo 16)"
DEFAULT_TEST_CONCURRENCY=8
case "$SUITE" in
  cache-components-dev|turbopack-dev)
    # Dev suites run concurrent next dev servers + Playwright browsers with
    # tight 3-10s cold-compilation assertions; give each worker dedicated,
    # non-overlapping vCPUs (4 workers on 16-vCPU / 32 GB, 8 on 32-vCPU / 64 GB).
    if [[ "$NEXT_TEST_WORKER_CPUS" =~ ^[1-9][0-9]*$ ]] && [[ "$HOST_CPUS" =~ ^[1-9][0-9]*$ ]]; then
      DEFAULT_TEST_CONCURRENCY=$((HOST_CPUS / NEXT_TEST_WORKER_CPUS))
    else
      DEFAULT_TEST_CONCURRENCY=4
    fi
    if [ "$DEFAULT_TEST_CONCURRENCY" -lt 4 ]; then
      DEFAULT_TEST_CONCURRENCY=4
    fi
    ;;
  cache-components-prod|turbopack-prod)
    # Prod suites tolerate moderate CPU overlap because builds and server checks
    # have I/O idle time; scale from 8 workers on 16-vCPU to 12 on 32-vCPU while
    # preserving shared Playwright browser IPC and RAM headroom.
    if [[ "$HOST_CPUS" =~ ^[1-9][0-9]*$ ]] && [ "$HOST_CPUS" -ge 32 ]; then
      DEFAULT_TEST_CONCURRENCY=12
    fi
    ;;
esac
export TEST_CONCURRENCY="${TEST_CONCURRENCY:-$DEFAULT_TEST_CONCURRENCY}"
export BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA=1
export RUST_BACKTRACE=0
export GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-/tmp/github-step-summary.md}"
touch "$GITHUB_STEP_SUMMARY"

ensure_go() {
  if ! command -v go >/dev/null 2>&1; then
    local arch go_arch
    arch="$(uname -m)"
    case "$arch" in
      x86_64) go_arch=amd64 ;;
      aarch64|arm64) go_arch=arm64 ;;
      *) echo "Unsupported arch: $arch" >&2; exit 1 ;;
    esac
    curl -fsSL "https://go.dev/dl/go1.24.4.linux-${go_arch}.tar.gz" | tar -xz -C /tmp
    export PATH="/tmp/go/bin:$PATH"
  fi
}

# test/lib/next-modes/base.ts strips every PATH entry containing
# `node_modules/.bin` before spawning `pnpm next`. If the host's `pnpm` lives
# only under a `node_modules/.bin` path (as on Vercel CI's Ubuntu image),
# expose it via a clean directory so isolated tests can still spawn `pnpm`.
ensure_clean_pnpm_path() {
  local pnpm_bin clean_path
  pnpm_bin="$(command -v pnpm || true)"
  [ -n "$pnpm_bin" ] || return 0
  clean_path="$(node -e '
    const path = require("path");
    process.stdout.write(
      (process.env.PATH || "")
        .split(path.delimiter)
        .filter((part) => !part.includes(path.join("node_modules", ".bin")))
        .join(path.delimiter)
    );
  ')"
  if ! PATH="$clean_path" command -v pnpm >/dev/null 2>&1; then
    pnpm_bin="$(node -e 'process.stdout.write(require("path").resolve(process.argv[1]))' "$pnpm_bin")"
    mkdir -p /tmp/vercel-ci-bin
    cat > /tmp/vercel-ci-bin/pnpm <<EOF
#!/usr/bin/env bash
exec "$pnpm_bin" "\$@"
EOF
    chmod +x /tmp/vercel-ci-bin/pnpm
    export PATH="/tmp/vercel-ci-bin:$PATH"
  fi
}

case "$SUITE" in
  unit)
    case "$NODE_VER" in
      24)
        git config --global user.name "vercel-ci-bot" || true
        git config --global user.email "infra+ci@vercel.com" || true
        ensure_clean_pnpm_path
        ensure_go
        exec node run-tests.js --type unit
        ;;
      20)
        export VERCEL_CI_NEED_GO=1
        exec bash scripts/vercel-ci/run-node.sh 20.19 node run-tests.js --type unit
        ;;
      22)
        export VERCEL_CI_NEED_GO=1
        exec bash scripts/vercel-ci/run-node.sh 22 node run-tests.js --type unit
        ;;
      *)
        echo "Unsupported Node version: $NODE_VER" >&2
        exit 1
        ;;
    esac
    ;;
  next-config-ts-native-ts)
    export __NEXT_NODE_NATIVE_TS_LOADER_ENABLED=true
    export __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES=true
    export NODE_OPTIONS=--experimental-transform-types
    # None of the native-ts config suites open a browser; skip the shared
    # Playwright server so Node 24 runs natively on ci:os:ubuntu and Node 22
    # uses the lightweight node:22-bookworm image instead of Playwright Docker.
    export NEXT_TEST_SKIP_SHARED_BROWSER=1
    case "$NODE_VER" in
      24)
        git config --global user.name "vercel-ci-bot" || true
        git config --global user.email "infra+ci@vercel.com" || true
        ensure_clean_pnpm_path
        shopt -s globstar nullglob
        exec node scripts/run-native-ts-config-tests.mjs test/e2e/app-dir/next-config-ts-native-{ts,mts}/**/*.test.ts
        ;;
      22)
        exec bash scripts/vercel-ci/run-node.sh 22 bash -euo pipefail -c \
          'shopt -s globstar nullglob && exec node scripts/run-native-ts-config-tests.mjs test/e2e/app-dir/next-config-ts-native-{ts,mts}/**/*.test.ts'
        ;;
      *)
        echo "Unsupported Node version: $NODE_VER" >&2
        exit 1
        ;;
    esac
    ;;
  firefox-safari)
    exec bash scripts/vercel-ci/run-playwright.sh "$NODE_VER" bash scripts/vercel-ci/run-firefox-safari.sh
    ;;
  switchyard-prod)
    if [ $# -lt 1 ]; then
      echo "Usage: $0 switchyard-prod <node-version> <1/2|2/2>" >&2
      exit 1
    fi
    export VERCEL_CI_NEED_GO=1
    # Go's race detector needs a C compiler to build.
    export VERCEL_CI_NEED_BUILD_TOOLS=1
    exec bash scripts/vercel-ci/run-playwright.sh "$NODE_VER" bash scripts/vercel-ci/run-switchyard-prod.sh "$1"
    ;;
  cache-components-dev)
    if [ $# -lt 1 ]; then
      echo "Usage: $0 cache-components-dev <node-version> <group>" >&2
      exit 1
    fi
    export VERCEL_CI_NEED_GO=1
    exec bash scripts/vercel-ci/run-chromium-ubuntu.sh "$NODE_VER" bash scripts/vercel-ci/run-cache-components.sh dev "$1"
    ;;
  cache-components-prod)
    if [ $# -lt 1 ]; then
      echo "Usage: $0 cache-components-prod <node-version> <group>" >&2
      exit 1
    fi
    export VERCEL_CI_NEED_GO=1
    exec bash scripts/vercel-ci/run-chromium-ubuntu.sh "$NODE_VER" bash scripts/vercel-ci/run-cache-components.sh prod "$1"
    ;;
  turbopack-dev)
    if [ $# -lt 1 ]; then
      echo "Usage: $0 turbopack-dev <node-version> <group>" >&2
      exit 1
    fi
    export VERCEL_CI_NEED_GO=1
    exec bash scripts/vercel-ci/run-chromium-ubuntu.sh "$NODE_VER" bash scripts/vercel-ci/run-turbopack.sh dev "$1"
    ;;
  turbopack-prod)
    if [ $# -lt 1 ]; then
      echo "Usage: $0 turbopack-prod <node-version> <group>" >&2
      exit 1
    fi
    export VERCEL_CI_NEED_GO=1
    exec bash scripts/vercel-ci/run-chromium-ubuntu.sh "$NODE_VER" bash scripts/vercel-ci/run-turbopack.sh prod "$1"
    ;;
  *)
    echo "Unknown Vercel CI suite: $SUITE" >&2
    exit 1
    ;;
esac
