#!/usr/bin/env node
// Classifies the full git diff against a Storm snapshot base commit (fail-closed)
// to determine the minimum safe JS build work:
// - `none`: only paths known never to affect `pnpm build --filter='!@turbopack/nft'` changed
// - `next-src-no-bundle`: only added/modified files in non-bundled `packages/next/src/` subtrees
// - `next-src-bundle`: only added/modified files under `packages/next/src/`
// - `full`: any other change (including deletions/renames out of `packages/next/src/`,
//   `apps/bundle-analyzer/`, `errors/`, `docs/`, other `packages/`, `crates/*/js/`,
//   `turbopack/crates/*/js/`, or unknown files)

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

// Subtrees under `packages/next/src/` that emit only CommonJS `dist/` outputs and are never
// bundled into the 18 Rspack runtime/devtools bundles (`next_bundle`).
export const NEXT_NON_BUNDLE_SRC_REGEX =
  /^packages\/next\/src\/(cli|bin|telemetry|trace|diagnostics|experimental\/(testing|testmode))\//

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

export function isNonJsBuildPath(filePath) {
  if (NON_JS_FILES.has(filePath)) return true
  if (NON_JS_PREFIXES.some((prefix) => filePath.startsWith(prefix))) return true
  if (filePath.startsWith('crates/') && !/^crates\/[^/]+\/js\//.test(filePath))
    return true
  if (
    filePath.startsWith('turbopack/') &&
    !/^turbopack\/crates\/[^/]+\/js\//.test(filePath) &&
    !filePath.startsWith('turbopack/crates/turbopack-tests/tests/execution/')
  ) {
    return true
  }
  return false
}

export function parseGitNameStatusZ(output) {
  if (!output) return []
  const trimmed = output.endsWith('\0') ? output.slice(0, -1) : output
  if (!trimmed) return []
  const tokens = trimmed.split('\0')
  if (tokens.length % 2 !== 0) {
    throw new Error(
      `Unexpected git diff --no-renames --name-status -z output (${tokens.length} tokens)`
    )
  }
  const entries = []
  for (let i = 0; i < tokens.length; i += 2) {
    const status = tokens[i]
    const filePath = tokens[i + 1]
    if (!status || !filePath) {
      throw new Error(
        `Malformed git diff status entry at index ${i}: ${JSON.stringify(status)} -> ${JSON.stringify(filePath)}`
      )
    }
    entries.push({ status, path: filePath })
  }
  return entries
}

export function classifyJsBuildEntries(entries) {
  const jsEntries = entries.filter((entry) => !isNonJsBuildPath(entry.path))
  if (jsEntries.length === 0) {
    return 'none'
  }
  if (
    jsEntries.every(
      (entry) =>
        (entry.status === 'A' || entry.status === 'M') &&
        entry.path.startsWith('packages/next/src/')
    )
  ) {
    return jsEntries.every((entry) =>
      NEXT_NON_BUNDLE_SRC_REGEX.test(entry.path)
    )
      ? 'next-src-no-bundle'
      : 'next-src-bundle'
  }
  return 'full'
}

export function classifyJsBuildDiff(baseRef, cwd = process.cwd()) {
  if (!baseRef) {
    throw new Error('Missing base commit ref for JS build classification')
  }
  const out = execFileSync(
    'git',
    ['diff', '--no-renames', '--name-status', '-z', baseRef, 'HEAD'],
    { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
  )
  return classifyJsBuildEntries(parseGitNameStatusZ(out))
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
  const baseRef = process.argv[2] || process.env.STORM_SNAPSHOT_ROOT
  process.stdout.write(classifyJsBuildDiff(baseRef) + '\n')
}
