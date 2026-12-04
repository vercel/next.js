// Storm configuration for the Next.js repository (`vercel/next.js`).
//
// Starts from a Storm-managed Dockerfile-backed VCR base image (`scripts/storm/Dockerfile`,
// content-addressed with `rust-toolchain.toml`) that bakes:
// - OS packages: git, gcc, gcc-c++, make, and Amazon Linux 2023 Chromium shared libraries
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
//   pnpm storm:build-snapshot --publish --base origin/canary
import {
  defineConfig,
  vercelSandbox,
  type InstallStep,
  type RunnerStep,
  type ToolchainStep,
} from '@cnc-tools/storm/config'

/** A step's script: it stops at the first failure. storm runs a step with a login shell in the repository's root. */
const script = (...lines: readonly string[]): string =>
  ['set -euo pipefail', ...lines].join('\n')

// Verify toolchains baked into the VCR image against the base commit's `package.json` and `rust-toolchain.toml`.
// When the VCR image already holds the exact versions, this step finishes in ~1s. If `canary` bumps pnpm or
// `rust-toolchain.toml` before the VCR image ARG is updated, this step installs only the delta automatically.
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
  script: script(
    'export PATH="$HOME/.local/bin:$PATH"',
    `STORM_VERSIONS="$(node - <<'STORM_VERSIONS_EOF'\n${TOOLCHAIN_SYNC_SCRIPT}\nSTORM_VERSIONS_EOF\n)"`,
    'read -r STORM_PNPM_VERSION STORM_RUST_CHANNEL STORM_RUST_COMPONENTS <<< "$STORM_VERSIONS"',
    'if [ "$(pnpm --version 2>/dev/null || true)" != "$STORM_PNPM_VERSION" ]; then',
    '  corepack enable --install-directory "$HOME/.local/bin" pnpm',
    '  corepack install -g "pnpm@$STORM_PNPM_VERSION"',
    '  hash -r',
    'fi',
    'if ! rustc +"$STORM_RUST_CHANNEL" --version >/dev/null 2>&1; then',
    '  if [ -n "$STORM_RUST_COMPONENTS" ]; then',
    '    rustup toolchain install "$STORM_RUST_CHANNEL" --profile minimal --component "$STORM_RUST_COMPONENTS"',
    '  else',
    '    rustup toolchain install "$STORM_RUST_CHANNEL" --profile minimal',
    '  fi',
    'fi',
    'node --version',
    'pnpm --version',
    'rustc +"$STORM_RUST_CHANNEL" --version',
    'sccache --version',
    'cargo nextest --version',
    'go version',
    'git --version',
    'napi --help | sed -n 1p'
  ),
}

// Skip the published `@next/swc-*` postinstall download so tests always load the native binary built from source.
const INSTALL_SCRIPT = script(
  'export NEXT_SKIP_NATIVE_POSTINSTALL=1',
  'pnpm install --frozen-lockfile'
)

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
// Cargo `target/` and `sccache` remain inside the snapshot so unchanged workspace crates are reused.
const NATIVE_SCRIPT = `node -p 'require("./package.json").scripts["build-native-release-with-assertions"]'`
const NATIVE_BUILD = [
  "TIMEFORMAT='The native build took %R seconds'",
  `time (cd packages/next-swc && native="$(${NATIVE_SCRIPT})" && echo "$native" && eval "$native")`,
  'if command -v sccache >/dev/null 2>&1; then sccache --show-stats | grep -E "Compile requests|Cache hits|Cache misses|Non-cacheable" || true; fi',
]
const NATIVE: RunnerStep = {
  label: 'Building the native bindings (release-with-assertions)',
  script: script(
    ...NATIVE_BUILD,
    'du -sh target packages/next-swc/native/*.node',
    'df -h /'
  ),
}

// Persistent temp/cache paths baked into the snapshot under `$HOME/.cache/storm-next/`.
const STORM_TEST_TMP_DIR = '/home/vercel-sandbox/.cache/storm-next/test-tmp'
const STORM_STARTER_MANIFEST = '$HOME/.cache/storm-next/starter.json'

// Build JS packages (excluding `@turbopack/nft`, a separate cargo build not needed by e2e tests).
// Turbo's local cache is preserved in the snapshot, and we also warm an incremental TypeScript
// buildinfo file outside the repo working tree so per-run edits inside `packages/next/src/`
// avoid both a full non-incremental `tsc` pass (~31-43s) and a Turbo global-hash cache bust
// across unrelated workspace packages (root `package.json` depends on `next: workspace:*`).
const NEXT_TSBUILDINFO = '$HOME/.cache/storm-next/next-build.tsbuildinfo'
const NEXT_INCREMENTAL_TYPES_CMD = `pnpm exec tsc --project tsconfig.build.json --declaration --emitDeclarationOnly --stripInternal --incremental --tsBuildInfoFile "${NEXT_TSBUILDINFO}" --declarationDir dist`
const NEXT_BUILD = [
  'export NEXT_TELEMETRY_DISABLED=1',
  "pnpm build --filter='!@turbopack/nft'",
]
const BUILD: RunnerStep = {
  label: 'Building Next.js (pnpm build) and warming TS buildinfo',
  script: script(
    ...NEXT_BUILD,
    `mkdir -p "$(dirname "${NEXT_TSBUILDINFO}")"`,
    "TIMEFORMAT='Warming next incremental tsbuildinfo took %R seconds'",
    `time (cd packages/next && ${NEXT_INCREMENTAL_TYPES_CMD})`,
    `ls -lh "${NEXT_TSBUILDINFO}"`
  ),
}

// Pre-pack isolated test tarballs, pre-build the shared `NEXT_TEST_STARTER` install, and warm
// pnpm's content-addressable store + `NEXT_TEST_DIR` metadata cache for common fixture deps.
const PREWARM_E2E: RunnerStep = {
  label: 'Pre-warming isolated e2e tarballs, starter install, and pnpm cache',
  script: script(
    'export NEXT_TELEMETRY_DISABLED=1',
    `export NEXT_TEST_DIR="${STORM_TEST_TMP_DIR}"`,
    'mkdir -p "$NEXT_TEST_DIR"',
    "TIMEFORMAT='Pre-warming pack-for-isolated-tests took %R seconds'",
    'time pnpm turbo run pack-for-isolated-tests --output-logs new-only --ui stream',
    "TIMEFORMAT='Pre-warming e2e starter and pnpm cache took %R seconds'",
    'time node scripts/storm/prewarm-e2e.mjs',
    `du -sh "$HOME/.cache/storm-next/starter" "${STORM_TEST_TMP_DIR}"`
  ),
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

// Subtrees under `packages/next/src/` that emit only CommonJS `dist/` outputs and are never
// bundled into the 18 Rspack runtime/devtools bundles (`next_bundle`).
const NEXT_NON_BUNDLE_SRC_REGEX =
  '^packages/next/src/(cli|bin|telemetry|trace|diagnostics|experimental/(testing|testmode))/'

// Classify the full diff against the snapshot base (fail-closed): only paths known never to affect
// `pnpm build --filter='!@turbopack/nft'` are ignored. Any other path (including `apps/bundle-analyzer/`,
// `errors/`, `docs/`, `packages/`, `crates/*/js/`, `turbopack/crates/*/js/`, or unknown files) is treated
// as a JS build input so mixed or unrecognized edits always fall through to Turbo's build graph.
const JS_BUILD_CLASSIFY_SCRIPT = String.raw`
const { execFileSync } = require('node:child_process')

const NON_JS_PREFIXES = [
  'test/',
  'scripts/storm/',
  '.github/',
  '.agents/',
  '.claude/',
  '.codex/',
  '.cursor/',
  '.vscode/',
  '.cargo/',
  'examples/',
  'evals/',
  'contributing/',
  'review/',
  'skills/',
]
const NON_JS_FILES = new Set([
  'storm.config.mts',
  'run-tests.js',
  'jest.config.js',
  'jest.config.turbopack.js',
  'Cargo.toml',
  'Cargo.lock',
  'rust-toolchain.toml',
  'AGENTS.md',
  'REVIEW.md',
  'CODE_OF_CONDUCT.md',
  'UPGRADING.md',
  'contributing.md',
  'license.md',
])
const NEXT_NON_BUNDLE_RE = new RegExp(${JSON.stringify(NEXT_NON_BUNDLE_SRC_REGEX)})

function isNonJsBuildPath(p) {
  if (NON_JS_FILES.has(p)) return true
  if (NON_JS_PREFIXES.some((prefix) => p.startsWith(prefix))) return true
  if (p.startsWith('crates/') && !/^crates\/[^/]+\/js\//.test(p)) return true
  if (
    p.startsWith('turbopack/') &&
    !/^turbopack\/crates\/[^/]+\/js\//.test(p) &&
    !p.startsWith('turbopack/crates/turbopack-tests/tests/execution/')
  ) {
    return true
  }
  return false
}

function readGitPaths(args) {
  const out = execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  return out.split('\0').filter(Boolean)
}

const root = process.env.STORM_SNAPSHOT_ROOT
const allChanged = readGitPaths([
  'diff',
  '--no-renames',
  '-z',
  '--name-only',
  root,
  'HEAD',
])
const jsChanged = allChanged.filter((p) => !isNonJsBuildPath(p))
const deletedNextSrc = readGitPaths([
  'diff',
  '--no-renames',
  '-z',
  '--diff-filter=D',
  '--name-only',
  root,
  'HEAD',
  '--',
  'packages/next/src/',
])

let mode = 'full'
if (jsChanged.length === 0) {
  mode = 'none'
} else if (
  deletedNextSrc.length === 0 &&
  jsChanged.every((p) => p.startsWith('packages/next/src/'))
) {
  mode = jsChanged.every((p) => NEXT_NON_BUNDLE_RE.test(p))
    ? 'next-src-no-bundle'
    : 'next-src-bundle'
}
process.stdout.write(mode + '\n')
`.trim()

// Opt-in fast build flag passed by `scripts/storm/test.mjs` (`--fast-bundle`).
// Affects only `run.build` (never `snapshot.prebuild`), so every run reuses the exact same
// warm snapshot regardless of flags.
const FAST_BUNDLE_ENABLED = process.env.STORM_NEXT_FAST_BUNDLE === '1'

function selectFastBundleTasks(): string[] {
  const turbo =
    !process.env.STORM_NEXT_BUNDLER ||
    process.env.STORM_NEXT_BUNDLER === 'turbo'
      ? '_turbo'
      : ''

  // Rebuild both dev and prod runtimes (and both standard and experimental
  // React channels) for the selected bundler: production tests such as
  // `--debug-prerender` run with `NODE_ENV=development` (which selects the
  // dev runtime in `module.compiled.js`), and fixtures opt into experimental
  // React via `next.config` independently of CLI flags.
  return [
    `next_bundle_app_dev${turbo}`,
    `next_bundle_app_dev${turbo}_experimental`,
    `next_bundle_app_prod${turbo}`,
    `next_bundle_app_prod${turbo}_experimental`,
    `next_bundle_pages_dev${turbo}`,
    `next_bundle_pages_prod${turbo}`,
    `next_bundle_app_worker_dev${turbo}`,
    `next_bundle_app_worker_dev${turbo}_experimental`,
    'next_bundle_server',
    'next_bundle_devtools',
  ]
}

const FAST_BUNDLE_TASKS = FAST_BUNDLE_ENABLED ? selectFastBundleTasks() : []
const RUNTIME_COMPILE_CMD = FAST_BUNDLE_ENABLED
  ? `pnpm exec taskr next_compile && pnpm exec taskr -m=parallel ${FAST_BUNDLE_TASKS.join(' ')} ncc_react_refresh_utils ncc_next_font capsize_metrics`
  : 'pnpm exec taskr compile'
const RUNTIME_COMPILE_LABEL = FAST_BUNDLE_ENABLED
  ? `fast-bundle (${FAST_BUNDLE_TASKS.length} bundles)`
  : 'compile'

// Run incremental native (only when Rust inputs changed since the snapshot's base) and JS builds
// in parallel. Skipping `napi build` on pure JS/test changes avoids the ~15s `vergen_gitcl` relink
// of `next-napi-bindings`. When only added/modified files under `packages/next/src/` changed, run
// `taskr compile` (or `taskr next_compile` when only non-bundled subtrees changed, or the selected
// `--fast-bundle` subset) and incremental `tsc` in parallel without wiping `dist/` or rebuilding
// unrelated workspace packages.
const RUN_BUILD: RunnerStep = {
  label: 'Building changed native bindings and Next.js',
  script: script(
    'export STORM_SNAPSHOT_ROOT="$(git rev-list --max-parents=0 HEAD)"',
    'NATIVE_PID=""',
    `if ! compgen -G 'packages/next-swc/native/*.node' >/dev/null || [ -n "$(git diff --name-only "$STORM_SNAPSHOT_ROOT" HEAD -- ${NATIVE_BUILD_PATHS})" ]; then`,
    '  (',
    ...NATIVE_BUILD.map((line) => `    ${line}`),
    '  ) &',
    '  NATIVE_PID=$!',
    'else',
    "  echo '[storm-build] No Rust inputs changed since snapshot base; reusing snapshot native binary'",
    'fi',
    'export NEXT_TELEMETRY_DISABLED=1',
    `JS_BUILD_MODE="$(node - <<'STORM_JS_CLASSIFY_EOF'\n${JS_BUILD_CLASSIFY_SCRIPT}\nSTORM_JS_CLASSIFY_EOF\n)"`,
    'if [ "$JS_BUILD_MODE" != "none" ]; then',
    `  rm -f "${STORM_STARTER_MANIFEST}"`,
    'fi',
    'BUILD_STATUS=0',
    'if [ "$JS_BUILD_MODE" = "none" ] && [ -d packages/next/dist ]; then',
    "  echo '[storm-build] No JS workspace inputs changed since snapshot base; reusing snapshot JS build'",
    `elif { [ "$JS_BUILD_MODE" = "next-src-bundle" ] || [ "$JS_BUILD_MODE" = "next-src-no-bundle" ]; } && [ -d packages/next/dist ] && [ -f "${NEXT_TSBUILDINFO}" ]; then`,
    '  (cd packages/next && pnpm exec taskr precompile) || BUILD_STATUS=$?',
    '  if [ "$BUILD_STATUS" -eq 0 ]; then',
    '    if [ "$JS_BUILD_MODE" = "next-src-bundle" ]; then',
    `      echo '[storm-build] Fast path: only packages/next/src/ changed; running next ${RUNTIME_COMPILE_LABEL} + incremental tsc in parallel'`,
    `      (cd packages/next && TIMEFORMAT='[storm-build] next ${RUNTIME_COMPILE_LABEL} finished in %Rs' && time (${RUNTIME_COMPILE_CMD})) &`,
    '    else',
    "      echo '[storm-build] Fast path: only non-runtime packages/next/src/ subtrees changed; skipping next_bundle'",
    "      (cd packages/next && TIMEFORMAT='[storm-build] next next_compile finished in %Rs' && time pnpm exec taskr next_compile) &",
    '    fi',
    '    COMPILE_PID=$!',
    `    (cd packages/next && TIMEFORMAT='[storm-build] next incremental tsc finished in %Rs' && time ${NEXT_INCREMENTAL_TYPES_CMD}) &`,
    '    TYPES_PID=$!',
    '    wait "$COMPILE_PID" || BUILD_STATUS=$?',
    '    wait "$TYPES_PID" || BUILD_STATUS=$?',
    '  fi',
    'else',
    "  pnpm build --filter='!@turbopack/nft' || BUILD_STATUS=$?",
    'fi',
    'if [ -n "$NATIVE_PID" ]; then',
    '  wait "$NATIVE_PID" || BUILD_STATUS=$?',
    'fi',
    'exit "$BUILD_STATUS"'
  ),
}

// Playwright's install command is a <1s no-op when the VCR image already holds the repo's exact Chromium
// headless shell revision, and automatically downloads the new revision if Playwright is bumped before the image.
const VERIFY_CHROMIUM: RunnerStep = {
  label: 'Verifying Chromium headless shell',
  script: script(
    'pnpm playwright install --only-shell chromium',
    'shell="$(find "$HOME/.cache/ms-playwright" -type f -name chrome-headless-shell | head -n 1)"',
    '"$shell" --version',
    'if ldd "$shell" | grep "not found"; then echo "Chromium lacks the libraries above" >&2; exit 1; fi'
  ),
}

export default defineConfig({
  scope: 'vercel-internal-playground',
  project: 'vercel-sandbox-default-project',
  runner: vercelSandbox({
    name: 'nextjs',
    // Storm-managed Dockerfile-backed VCR image: content-addressed with `rust-toolchain.toml`,
    // built in a disposable BuildKit sandbox on a miss, and reused automatically across runs.
    image: {
      kind: 'dockerfile',
      dockerfile: 'scripts/storm/Dockerfile',
      repository: 'nextjs-runner',
      files: ['rust-toolchain.toml'],
    },
    snapshot: {
      // The native build from scratch dominates snapshot creation, and cargo scales across all vCPUs.
      vcpus: 32,
      summary:
        'VCR toolchains check, frozen install, native bindings, Next.js build, pre-warmed e2e starter/cache, and Chromium check',
      // Use the default local git archive upload (~53 MB) rather than `git-fetch` so developers
      // can build local branch snapshots (`storm snapshots build --base HEAD`) on unpushed commits.
      toolchains: [VERIFY_TOOLCHAINS],
      prebuild: [SNAPSHOT_INSTALL, NATIVE, BUILD, PREWARM_E2E, VERIFY_CHROMIUM],
    },
    run: { install: RUN_INSTALL, build: RUN_BUILD },
    // Use 32-vCPU sandboxes (64 GiB RAM) so incremental core Turbopack Rust rebuilds scale across parallel crate waves.
    vcpus: 32,
    // Allow horizontal fan-out with `storm exec --sandboxes <N>` and `pnpm test-storm --sandboxes <N>`.
    sandboxes: { max: 32 },
    // Full `test/e2e` fan-out runs can exceed storm's default 60m timeout.
    timeout: '90m',
    // CI `test turbopack dev` env vars beside mode/bundler (which `scripts/storm/run-tests.mjs` / `pnpm test-dev-turbo` set).
    env: {
      TURBOPACK_DEV: '1',
      __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES: 'true',
      RUST_BACKTRACE: '1',
      NEXT_TELEMETRY_DISABLED: '1',
      NEXT_TEST_DIR: STORM_TEST_TMP_DIR,
      NEXT_TEST_PREFER_OFFLINE: '1',
      BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA: '1',
      TEST_CONCURRENCY: '8',
      TURBO_TASKS_AVAILABLE_PARALLELISM: '4',
      NEXT_TURBOPACK_IO_CONCURRENCY: '64',
    },
    baseRefs: ['canary', 'origin/canary'],
  }),
})
