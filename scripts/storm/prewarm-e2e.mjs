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

import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')

const STORM_CACHE_ROOT = path.join(os.homedir(), '.cache', 'storm-next')
const TEST_TMP_DIR =
  process.env.NEXT_TEST_DIR || path.join(STORM_CACHE_ROOT, 'test-tmp')
const STARTER_DIR = path.join(STORM_CACHE_ROOT, 'starter')
const STARTER_MANIFEST = path.join(STORM_CACHE_ROOT, 'starter.json')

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

function readReactPeerVersion() {
  const runTestsSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'run-tests.js'),
    'utf8'
  )
  const match = /const nextjsReactPeerVersion\s*=\s*"([^"]+)"/.exec(runTestsSrc)
  if (!match) {
    throw new Error('Could not parse nextjsReactPeerVersion from run-tests.js')
  }
  return match[1]
}

function readDefaultCustomDeps() {
  const baseSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'test/lib/next-modes/base.ts'),
    'utf8'
  )
  const blockMatch = /const finalDependencies\s*=\s*\{([\s\S]*?)\}/.exec(
    baseSrc
  )
  if (!blockMatch) {
    throw new Error(
      'Could not parse finalDependencies from test/lib/next-modes/base.ts'
    )
  }
  const deps = {}
  for (const name of [
    '@types/react',
    '@types/react-dom',
    'typescript',
    '@types/node',
  ]) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const versionMatch = new RegExp(
      `['"]?${escaped}['"]?\\s*:\\s*['"]([^'"]+)['"]`
    ).exec(blockMatch[1])
    if (!versionMatch) {
      throw new Error(
        `Could not parse default version for ${name} from test/lib/next-modes/base.ts`
      )
    }
    deps[name] = versionMatch[1]
  }
  return deps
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

  const require = createRequire(import.meta.url)
  const { createNextInstall } = require(
    path.join(REPO_ROOT, 'test/lib/create-next-install.js')
  )

  const reactVersion = readReactPeerVersion()
  const defaultCustomDeps = readDefaultCustomDeps()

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

main().catch((err) => {
  console.error('[storm-prewarm] Failed:', err)
  process.exit(1)
})
