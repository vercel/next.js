#!/usr/bin/env node
// Pre-warms isolated e2e test setup inside a Storm runner snapshot:
// 1. Creates a persistent `NEXT_TEST_DIR` under `$HOME/.cache/storm-next/test-tmp`
//    so pnpm's isolated `--config.cacheDir` metadata cache survives snapshot creation
//    and shares a filesystem with pnpm's content-addressable store (enabling hard-links).
// 2. Runs `createNextInstall` for the default shared starter (`react` + `react-dom`),
//    moves it to `$HOME/.cache/storm-next/starter`, and writes `starter.json` so
//    test-only and Rust-only Storm runs skip `packPackages` and starter `pnpm install`.
// 3. Runs a throwaway `createNextInstall` with the default TypeScript/types deps and
//    the highest-frequency pinned custom test deps (`sass`, `sass-embedded`, etc.),
//    then deletes that throwaway dir so the pnpm store and metadata cache stay warm
//    for both rebuilt starters and custom-dependency e2e suites.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(scriptDir, '../..')

const STORM_CACHE_ROOT = path.join(os.homedir(), '.cache', 'storm-next')
const TEST_TMP_DIR =
  process.env.NEXT_TEST_DIR || path.join(STORM_CACHE_ROOT, 'test-tmp')
const STARTER_DIR = path.join(STORM_CACHE_ROOT, 'starter')
export const STARTER_MANIFEST = path.join(STORM_CACHE_ROOT, 'starter.json')

// Files whose contents define the shared starter install recipe and defaults.
// Packed workspace tarballs are invalidated separately whenever JS build inputs change.
export const STARTER_INPUT_FILES = [
  'package.json',
  'pnpm-workspace.yaml',
  'run-tests.js',
  'scripts/storm/prewarm-e2e.mjs',
  'test/lib/create-next-install.js',
  'test/lib/default-test-deps.js',
  'test/lib/link-packed-packages.js',
  'test/lib/pnpm-security-settings.js',
]

// High-frequency pinned third-party test fixture dependencies (all well past
// pnpm-workspace.yaml's 48h `minimumReleaseAge` window).
const COMMON_FIXTURE_DEPS = {
  sass: '1.54.0',
  'sass-embedded': '1.75.0',
  nanoid: '4.0.1',
  'server-only': '0.0.1',
  'get-port': '5.1.1',
  '@mdx-js/loader': '2.2.1',
  '@mdx-js/react': '2.2.1',
  'styled-components': '6.1.16',
  postcss: '8.4.38',
}

export function computeStarterInputsHash(repoRoot = REPO_ROOT) {
  const hash = createHash('sha256')
  for (const relPath of STARTER_INPUT_FILES) {
    const absPath = path.join(repoRoot, relPath)
    let content
    try {
      content = fs.readFileSync(absPath)
    } catch {
      return null
    }
    hash.update(relPath)
    hash.update('\0')
    hash.update(content)
    hash.update('\0')
  }
  return hash.digest('hex')
}

const mockTrace = () => ({
  traceAsyncFn: (fn) => fn(mockTrace()),
  traceFn: (fn) => fn(mockTrace()),
  traceChild: () => mockTrace(),
})

async function main() {
  const startedAt = Date.now()
  fs.mkdirSync(STORM_CACHE_ROOT, { recursive: true })
  fs.mkdirSync(TEST_TMP_DIR, { recursive: true })

  // Ensure snapshot pre-warming always populates the store and metadata cache
  // cleanly rather than failing if a package isn't cached yet.
  delete process.env.NEXT_TEST_PREFER_OFFLINE
  delete process.env.NEXT_TEST_STARTER
  delete process.env.NEXT_TEST_PKG_PATHS
  delete process.env.NEXT_TEST_USE_RSPACK
  delete process.env.NEXT_TEST_WASM
  process.env.NEXT_TEST_DIR = TEST_TMP_DIR

  const cjsRequire = createRequire(import.meta.url)
  const { createNextInstall } = cjsRequire(
    path.join(REPO_ROOT, 'test/lib/create-next-install.js')
  )
  const {
    nextjsReactPeerVersion: reactVersion,
    DEFAULT_ISOLATED_TEST_DEPS: defaultCustomDeps,
  } = cjsRequire(path.join(REPO_ROOT, 'test/lib/default-test-deps.js'))

  const inputsHash = computeStarterInputsHash(REPO_ROOT)
  if (!inputsHash) {
    throw new Error('Could not compute starter inputs hash')
  }

  console.log(
    `[storm-prewarm] Building shared e2e starter (react=${reactVersion}, NEXT_TEST_DIR=${TEST_TMP_DIR})`
  )
  const { installDir, pkgPaths } = await createNextInstall({
    parentSpan: mockTrace(),
    dependencies: {
      react: reactVersion,
      'react-dom': reactVersion,
    },
  })

  fs.rmSync(STARTER_DIR, { recursive: true, force: true })
  fs.renameSync(installDir, STARTER_DIR)

  const serializedPkgPaths = Array.from(pkgPaths.entries())
  const manifest = {
    starterDir: STARTER_DIR,
    pkgPaths: serializedPkgPaths,
    nativeDir: process.env.NEXT_TEST_NATIVE_DIR || null,
    reactVersion,
    inputsHash,
  }
  fs.writeFileSync(STARTER_MANIFEST, JSON.stringify(manifest, null, 2) + '\n')
  console.log(
    `[storm-prewarm] Saved pre-built starter to ${STARTER_DIR} (${serializedPkgPaths.length} packed workspace packages)`
  )

  // Reuse packed tarballs for the cache-warming install so `packPackages` is
  // not invoked a second time.
  process.env.NEXT_TEST_PKG_PATHS = JSON.stringify(serializedPkgPaths)

  const warmupDeps = {
    react: reactVersion,
    'react-dom': reactVersion,
    ...defaultCustomDeps,
    ...COMMON_FIXTURE_DEPS,
  }
  console.log(
    `[storm-prewarm] Warming pnpm store + metadata cache for ${Object.keys(warmupDeps).length} common fixture dependencies`
  )
  const { installDir: warmupDir } = await createNextInstall({
    parentSpan: mockTrace(),
    dependencies: warmupDeps,
  })
  fs.rmSync(warmupDir, { recursive: true, force: true })

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
  console.log(`[storm-prewarm] E2E pre-warming completed in ${elapsed}s`)
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return (
      fs.realpathSync(process.argv[1]) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    )
  } catch {
    return false
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error('[storm-prewarm] Failed:', err)
    process.exit(1)
  })
}
