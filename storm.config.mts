// Storm configuration for the Next.js repository (`vercel/next.js`).
//
// Starts from a Storm-managed Dockerfile-backed VCR base image (`scripts/storm/Dockerfile`,
// content-addressed with `rust-toolchain.toml`) that bakes:
// - OS packages: git, build-essential (gcc, g++, make), and Ubuntu Chromium shared libraries
// - Toolchains: Node 20.9.0 (+ Corepack 0.34.7 and @napi-rs/cli 3.4.1), pnpm 12.23.0, Go 1.24.13
// - Rust: rustup + pinned toolchain/components from `rust-toolchain.toml`, sccache, and cargo-nextest
// - Browser: Playwright Chromium headless shell
//
// Storm hashes `scripts/storm/Dockerfile` and `rust-toolchain.toml` into a content-addressed VCR
// tag, reuses the image automatically on a hit, and rebuilds it in a disposable BuildKit sandbox on
// a miss (or via `pnpm storm:build-image`).
//
// The runner snapshot layers the compiled repository state on top of that VCR image:
// - the base commit's tracked files (uploaded as a local git archive so `storm snapshots build --base <ref>` works on unpushed branch commits too)
// - a frozen `pnpm install` (skipping the published `@next/swc-*` download)
// - a source build of the native bindings (`release-with-assertions`) with Cargo `target/` + sccache
// - a Next.js build (`pnpm build --filter='!@turbopack/nft'`) with Turbo's local cache
//
// Publish merge-base snapshots to the project's shared snapshot index (for CI / team reuse):
//   pnpm storm:build-snapshot --shared --base origin/canary
import {
  defineConfig,
  vercelSandbox,
  type InstallStep,
  type RunnerStep,
  type ToolchainStep,
} from '@cnc-tools/storm-sdk/config'

/** Dedent a raw template string while preserving indentation of multiline interpolations. */
const dedent = (
  strings: TemplateStringsArray,
  ...values: readonly string[]
): string => {
  let result = strings.raw[0] ?? ''
  for (let i = 0; i < values.length; i++) {
    const linePrefix = result.slice(result.lastIndexOf('\n') + 1)
    const indent = /^[ \t]*$/.test(linePrefix) ? linePrefix : ''
    result += values[i].replace(/\n/g, `\n${indent}`) + strings.raw[i + 1]
  }
  const lines = result
    .replace(/^\n/, '')
    .replace(/\n[ \t]*$/, '')
    .split('\n')
  const minIndent = lines.reduce((min, line) => {
    if (line.trim().length === 0) return min
    const leading = line.match(/^[ \t]*/)?.[0].length ?? 0
    return Math.min(min, leading)
  }, Infinity)
  if (!Number.isFinite(minIndent) || minIndent === 0) {
    return lines.join('\n')
  }
  return lines
    .map((line) => (line.trim().length === 0 ? '' : line.slice(minIndent)))
    .join('\n')
}

/** A step's script: it stops at the first failure. storm runs a step with a login shell in the repository's root. */
const script = (
  strings: TemplateStringsArray,
  ...values: readonly string[]
): string => `set -euo pipefail\n${dedent(strings, ...values)}`

// Verify toolchains baked into the VCR image against the base commit's `package.json` and `rust-toolchain.toml`.
// Storm's `image: { kind: 'dockerfile' }` hashes static files (no generated Dockerfiles or build args).
// `rust-toolchain.toml` is already in `image.files`, so Rust bumps rebuild the VCR image automatically;
// `package.json` is intentionally omitted from `image.files` because unrelated edits would invalidate the full
// VCR image. When the image already holds the exact versions, this step finishes in ~1s; otherwise it installs
// only the delta (e.g. a `packageManager` pnpm bump or a snapshot built at an older base commit).
const TOOLCHAIN_SYNC_SCRIPT = String.raw`
const fs = require('node:fs')
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'))
const pnpm = /^pnpm@(\d+\.\d+\.\d+)/.exec(pkg.packageManager ?? '')?.[1]
if (!pnpm) {
  console.error("package.json's packageManager isn't a pnpm version: " + String(pkg.packageManager))
  process.exit(1)
}
const toml = fs.readFileSync('rust-toolchain.toml', 'utf8')
const rustChannel = /^channel\s*=\s*"([A-Za-z0-9.-]+)"/m.exec(toml)?.[1]
if (!rustChannel) {
  console.error('rust-toolchain.toml has no channel')
  process.exit(1)
}
const rawComponents = /^components\s*=\s*\[([^\]]*)\]/m.exec(toml)?.[1] ?? ''
const rustComponents = [...rawComponents.matchAll(/"([a-z0-9-]+)"/g)]
  .map(([, c]) => c)
  .join(',')
process.stdout.write([pnpm, rustChannel, rustComponents].join(' ') + '\n')
`.trim()

const VERIFY_TOOLCHAINS: ToolchainStep = {
  label: 'Verifying toolchains (from VCR image)',
  baseFiles: ['package.json', 'rust-toolchain.toml'],
  script: script`
    export PATH="$HOME/.local/bin:$PATH"
    STORM_VERSIONS="$(node - <<'STORM_VERSIONS_EOF'
    ${TOOLCHAIN_SYNC_SCRIPT}
    STORM_VERSIONS_EOF
    )"
    read -r STORM_PNPM_VERSION STORM_RUST_CHANNEL STORM_RUST_COMPONENTS <<< "$STORM_VERSIONS"
    if [ "$(pnpm --version 2>/dev/null || true)" != "$STORM_PNPM_VERSION" ]; then
      corepack enable --install-directory "$HOME/.local/bin" pnpm
      corepack install -g "pnpm@$STORM_PNPM_VERSION"
      hash -r
    fi
    if ! rustc +"$STORM_RUST_CHANNEL" --version >/dev/null 2>&1; then
      if [ -n "$STORM_RUST_COMPONENTS" ]; then
        rustup toolchain install "$STORM_RUST_CHANNEL" --profile minimal --component "$STORM_RUST_COMPONENTS"
      else
        rustup toolchain install "$STORM_RUST_CHANNEL" --profile minimal
      fi
    fi
    node --version
    pnpm --version
    rustc +"$STORM_RUST_CHANNEL" --version
    sccache --version
    cargo nextest --version
    go version
    git --version
    napi --help | sed -n 1p
  `,
}

// Skip the published `@next/swc-*` postinstall download so tests always load the native binary built from source.
const INSTALL_SCRIPT = script`
  export NEXT_SKIP_NATIVE_POSTINSTALL=1
  pnpm install --frozen-lockfile
`

const SNAPSHOT_INSTALL: RunnerStep = {
  label: 'Installing dependencies (pnpm install)',
  script: INSTALL_SCRIPT,
}

// Skip per-run `pnpm install` when no dependency manifest, lockfile, or patch changed since the snapshot's base.
const RUN_INSTALL: InstallStep = {
  label: 'Updating dependencies (pnpm install)',
  script: INSTALL_SCRIPT,
  whenChanged: [
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'package.json',
    '**/package.json',
    'patches/**',
  ],
}

// Build `next-napi-bindings` with the `release-with-assertions` cargo profile (matching CI).
// Running the script text directly in `packages/next-swc` uses the `napi` 3.4.1 linked in `$HOME/.local/bin`
// instead of the workspace's `@napi-rs/cli` 3.7.2 (which does not run on Node 20.9.0).
// Cargo output and sccache remain inside the snapshot so per-run Rust builds are incremental.
const NATIVE_SCRIPT = `node -p 'require("./package.json").scripts["build-native-release-with-assertions"]'`
const NATIVE_BUILD = dedent`
  TIMEFORMAT='The native build took %R seconds'
  time (cd packages/next-swc && native="$(${NATIVE_SCRIPT})" && echo "$native" && eval "$native")
  if command -v sccache >/dev/null 2>&1; then sccache --show-stats | grep -E "Compile requests|Cache hits|Cache misses|Non-cacheable" || true; fi
`
const NATIVE: RunnerStep = {
  label: 'Building the native bindings (release-with-assertions)',
  script: script`
    ${NATIVE_BUILD}
    du -sh target packages/next-swc/native/*.node
    df -h /
  `,
}

// Persistent temp/cache paths baked into the snapshot under `$HOME/.cache/storm-next/`.
const STORM_TEST_TMP_DIR = '/vercel/.cache/storm-next/test-tmp'
const STORM_JEST_CACHE_DIR = '/vercel/.cache/storm-next/jest'
const STORM_STARTER_MANIFEST = '$HOME/.cache/storm-next/starter.json'

// Build JS packages (excluding `@turbopack/nft`, a separate cargo build not needed by e2e tests).
// Turbo's local cache is preserved in the snapshot.
const NEXT_BUILD = dedent`
  export NEXT_TELEMETRY_DISABLED=1
  pnpm build --filter='!@turbopack/nft'
`
const BUILD: RunnerStep = {
  label: 'Building Next.js (pnpm build)',
  script: script`
    ${NEXT_BUILD}
  `,
}

const PREWARM_JEST: RunnerStep = {
  label: 'Pre-warming the Jest Haste index',
  script: script`
    cache="${STORM_JEST_CACHE_DIR}"
    mkdir -p "$cache"
    prewarm="$(mktemp -d "$cache/prewarm.XXXXXX")"
    trap 'rm -rf "$prewarm"' EXIT
    pnpm exec jest --runInBand --listTests --cacheDirectory="$prewarm" > /dev/null
    node - "$prewarm" "$cache" <<'STORM_JEST_SNAPSHOT'
    const fs = require('node:fs')
    const path = require('node:path')
    const { deserialize, serialize } = require('node:v8')
    const [prewarm, cache] = process.argv.slice(2)
    const rootDir = path.resolve('test')
    for (const name of fs.readdirSync(prewarm)) {
      if (!name.startsWith('haste-map-')) continue
      const bytes = fs.readFileSync(path.join(prewarm, name))
      const hasteMap = deserialize(bytes)
      const ctimes = new Map()
      for (const [file, metadata] of hasteMap.files) {
        const info = fs.lstatSync(path.resolve(rootDir, file), {
          bigint: true,
          throwIfNoEntry: false,
        })
        if (info?.isFile() && info.mtime.getTime() === metadata[1] &&
            info.size === BigInt(metadata[2])) {
          ctimes.set(file, info.ctimeNs)
        }
      }
      fs.writeFileSync(path.join(cache, name), bytes)
      fs.writeFileSync(path.join(cache, name + '.storm-snapshot-v1'),
        serialize({ rootDir, hasteMap, ctimes }))
    }
    STORM_JEST_SNAPSHOT
  `,
}

// Pre-pack isolated test tarballs, pre-build the shared `NEXT_TEST_STARTER` install, and warm
// pnpm's content-addressable store + `NEXT_TEST_DIR` metadata cache for common fixture deps.
const PREWARM_E2E: RunnerStep = {
  label: 'Pre-warming isolated e2e tarballs, starter install, and pnpm cache',
  script: script`
    export NEXT_TELEMETRY_DISABLED=1
    export NEXT_TEST_DIR="${STORM_TEST_TMP_DIR}"
    mkdir -p "$NEXT_TEST_DIR"
    TIMEFORMAT='Pre-warming pack-for-isolated-tests took %R seconds'
    time pnpm turbo run pack-for-isolated-tests --output-logs new-only --ui stream
    if [ -f scripts/storm/prewarm-e2e.mjs ]; then
      TIMEFORMAT='Pre-warming e2e starter and pnpm cache took %R seconds'
      time node scripts/storm/prewarm-e2e.mjs
      du -sh "$HOME/.cache/storm-next/starter" "${STORM_TEST_TMP_DIR}"
    else
      echo '[storm-prewarm] scripts/storm/prewarm-e2e.mjs not present at snapshot base; skipping starter prewarm'
    fi
  `,
}

// Paths that affect `next-napi-bindings` (workspace Rust crates, cargo/toolchain config, and
// `packages/next/package.json` read by `crates/next-napi-bindings/build.rs`).
const NATIVE_BUILD_PATHS = [
  'Cargo.toml',
  'Cargo.lock',
  'rust-toolchain.toml',
  '.cargo',
  'crates',
  'turbopack',
  'packages/next-swc',
  'packages/next/package.json',
].join(' ')

// Run incremental native (only when Rust inputs changed since the snapshot's base) + JS builds.
// Skipping `napi build` on pure JS/test changes avoids the ~15s `vergen_gitcl` relink of `next-napi-bindings`.
const RUN_BUILD: RunnerStep = {
  label: 'Building changed native bindings and Next.js',
  script: script`
    STORM_SNAPSHOT_ROOT="$(git rev-list --max-parents=0 HEAD)"
    if ! compgen -G 'packages/next-swc/native/*.node' >/dev/null || [ -n "$(git diff --no-renames --name-only "$STORM_SNAPSHOT_ROOT" HEAD -- ${NATIVE_BUILD_PATHS})" ]; then
      ${NATIVE_BUILD}
    else
      echo '[storm-build] No Rust inputs changed since snapshot base; reusing snapshot native binary'
    fi
    # Rust source edits rebuild the native binary in place; the starter loads it from that directory.
    # GitHub workflow edits don't change the packages used by the starter.
    # Keep other files under crates/ and turbopack/ eligible to invalidate the starter: they can contain JS inputs.
    if [ -n "$(git diff --no-renames --name-only "$STORM_SNAPSHOT_ROOT" HEAD -- . ':!test/' ':!.github/workflows/' ':!scripts/storm/' ':!storm.config.mts' ':!run-tests.js' ':!Cargo.toml' ':!Cargo.lock' ':!rust-toolchain.toml' ':!.cargo/' ':(exclude,glob)crates/**/*.rs' ':(exclude,glob)turbopack/**/*.rs')" ]; then
      rm -f "${STORM_STARTER_MANIFEST}"
    fi
    ${NEXT_BUILD}
  `,
}

// Playwright's install command is a <1s no-op when the VCR image already holds the repo's exact Chromium
// headless shell revision, and automatically downloads the new revision if Playwright is bumped before the image.
const VERIFY_CHROMIUM: RunnerStep = {
  label: 'Verifying Chromium headless shell',
  script: script`
    pnpm playwright install --only-shell chromium
    shell="$(find "$HOME/.cache/ms-playwright" -type f \( -name chrome-headless-shell -o -name headless_shell \) | head -n 1)"
    test -n "$shell"
    "$shell" --version
    if ldd "$shell" | grep "not found"; then echo "Chromium lacks the libraries above" >&2; exit 1; fi
  `,
}

export default defineConfig({
  scope: 'vercel-internal-playground',
  project: 'nextjs-storm',
  runner: vercelSandbox({
    name: 'nextjs',
    // Storm-managed Dockerfile-backed VCR image: content-addressed with `rust-toolchain.toml`,
    // built in a disposable BuildKit sandbox on a miss, and reused automatically across runs.
    image: {
      kind: 'dockerfile',
      dockerfile: 'scripts/storm/Dockerfile',
      repository: 'nextjs-runner',
      files: ['rust-toolchain.toml'],
      platform: 'linux/arm64',
    },
    snapshot: {
      // The native build from scratch dominates snapshot creation, and cargo scales across all vCPUs.
      vcpus: 32,
      summary:
        'VCR toolchains check, frozen install, native bindings, Next.js build, pre-warmed Jest index and e2e starter/cache, and Chromium check',
      // Use the default local git archive upload (~53 MB) rather than `git-fetch` so developers
      // can build local branch snapshots (`storm snapshots build --base HEAD`) on unpushed commits.
      toolchains: [VERIFY_TOOLCHAINS],
      prebuild: [
        SNAPSHOT_INSTALL,
        NATIVE,
        BUILD,
        PREWARM_E2E,
        VERIFY_CHROMIUM,
        PREWARM_JEST,
      ],
    },
    run: { install: RUN_INSTALL, build: RUN_BUILD },
    // Use 32-vCPU sandboxes (64 GiB RAM) so incremental core Turbopack Rust rebuilds scale across parallel crate waves.
    vcpus: 32,
    // Allow horizontal fan-out with `storm exec --sandboxes <N>` and `pnpm test-storm --sandboxes <N>`.
    sandboxes: { max: 32 },
    // Match the default test timeout in .github/workflows/build_reusable.yml.
    timeout: '30m',
    // Shared test env vars beside mode/bundler (which `scripts/storm/run-tests.mjs` / `pnpm test-dev-turbo` set).
    env: {
      __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES: 'true',
      RUST_BACKTRACE: '1',
      NEXT_TELEMETRY_DISABLED: '1',
      NEXT_TEST_DIR: STORM_TEST_TMP_DIR,
      NEXT_TEST_JEST_CACHE_DIR: STORM_JEST_CACHE_DIR,
      NEXT_TEST_PREFER_OFFLINE: '1',
      BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA: '1',
      TEST_CONCURRENCY: '8',
      TURBO_TASKS_AVAILABLE_PARALLELISM: '4',
      NEXT_TURBOPACK_IO_CONCURRENCY: '64',
    },
    baseRefs: ['canary', 'origin/canary'],
  }),
})
