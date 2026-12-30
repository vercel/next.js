#!/usr/bin/env node
// Runs a Next.js test slice inside a Storm runner sandbox.
//
// Designed for horizontal scale-out with `storm exec --sandboxes <N>`:
//   storm exec --sandboxes 14 -- node scripts/storm/run-tests.mjs --group {sandbox+1}/{sandboxes} --type e2e
//
// Responsibilities inside each sandbox:
// 1. Prints the sandbox CPU model for visibility into host performance.
// 2. Configures mode (`dev` | `start`), bundler (`turbo` | `webpack` | `rspack`), and experimental flags.
// 3. Resolves explicit test file/directory targets and invokes `run-tests.js`.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs as parseNodeArgs } from 'node:util'
import {
  computeStarterInputsHash,
  STARTER_INPUT_FILES,
  STARTER_MANIFEST,
} from './prewarm-e2e.mjs'

const cjsRequire = createRequire(import.meta.url)
const { nextjsReactPeerVersion } = cjsRequire(
  '../../test/lib/default-test-deps.js'
)

const TEST_FILE_REGEX = /\.test\.(js|ts|tsx)$/
const IGNORED_DIRS = new Set(['node_modules', '.next'])

export function toRepoRelativePath(target, repoRoot = process.cwd()) {
  const absPath = path.resolve(repoRoot, target)
  const relPath = path.relative(repoRoot, absPath).split(path.sep).join('/')
  if (
    relPath === '..' ||
    relPath.startsWith('../') ||
    path.isAbsolute(relPath)
  ) {
    throw new Error(`Path must be inside the repository: ${target}`)
  }
  return relPath || '.'
}

function collectTestFiles(dir, repoRoot, out) {
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue
      collectTestFiles(path.join(dir, entry.name), repoRoot, out)
    } else if (entry.isFile() && TEST_FILE_REGEX.test(entry.name)) {
      const rel = path
        .relative(repoRoot, path.join(dir, entry.name))
        .split(path.sep)
        .join('/')
      out.push(rel)
    }
  }
}

export function resolveTestTargets(targets, repoRoot = process.cwd()) {
  const resolved = []
  const seen = new Set()

  for (const target of targets) {
    let relPath
    try {
      relPath = toRepoRelativePath(target, repoRoot)
    } catch {
      throw new Error(`Test path must be inside the repository: ${target}`)
    }
    const absPath = path.resolve(repoRoot, relPath)

    let stat
    try {
      stat = fs.statSync(absPath)
    } catch {
      throw new Error(`Test path does not exist: ${target}`)
    }

    if (stat.isDirectory()) {
      const found = []
      collectTestFiles(absPath, repoRoot, found)
      if (found.length === 0) {
        throw new Error(
          `No test files (*.test.{js,ts,tsx}) found under directory: ${target}`
        )
      }
      for (const file of found) {
        if (!seen.has(file)) {
          seen.add(file)
          resolved.push(file)
        }
      }
    } else if (stat.isFile()) {
      if (!TEST_FILE_REGEX.test(relPath)) {
        throw new Error(
          `Unsupported test path (expected a *.test.{js,ts,tsx} file or directory): ${target}`
        )
      }
      if (!seen.has(relPath)) {
        seen.add(relPath)
        resolved.push(relPath)
      }
    } else {
      throw new Error(`Unsupported test path: ${target}`)
    }
  }

  return resolved
}

export const VALID_MODES = ['dev', 'start']
export const VALID_BUNDLERS = ['turbo', 'webpack', 'rspack']

export function normalizeModes(rawModes) {
  if (!rawModes || rawModes.length === 0) {
    return ['dev']
  }

  const modes = []
  for (const entry of rawModes) {
    for (const mode of entry.split(',')) {
      if (!VALID_MODES.includes(mode)) {
        throw new Error(`Invalid --mode "${mode}" (expected "dev" or "start")`)
      }
      if (!modes.includes(mode)) {
        modes.push(mode)
      }
    }
  }
  return modes
}

export function parseArgs(argv) {
  const { values, positionals } = parseNodeArgs({
    args: argv,
    options: {
      mode: { type: 'string', multiple: true },
      bundler: { type: 'string', default: 'turbo' },
      type: { type: 'string' },
      'test-pattern': { type: 'string' },
      'timings-data': { type: 'string' },
      group: { type: 'string', short: 'g' },
      experimental: { type: 'boolean', default: false },
    },
    allowPositionals: true,
    strict: true,
  })

  const modes = normalizeModes(values.mode)

  if (!VALID_BUNDLERS.includes(values.bundler)) {
    throw new Error(
      `Invalid --bundler "${values.bundler}" (expected "turbo", "webpack", or "rspack")`
    )
  }

  return {
    modes,
    bundler: values.bundler,
    type: values.type,
    testPattern: values['test-pattern'],
    timingsData: values['timings-data'],
    group: values.group,
    experimental: values.experimental,
    tests: positionals,
  }
}

function logHostInfo() {
  try {
    const cpuinfo = fs.readFileSync('/proc/cpuinfo', 'utf8')
    const model = /^model name\s*:\s*(.+)$/m.exec(cpuinfo)?.[1]
    if (model) {
      console.log(`[storm-run-tests] CPU: ${model}`)
    }
  } catch {
    // Non-Linux host; ignore.
  }
}

export function buildEnv(opts, mode = opts.modes[0], baseEnv = process.env) {
  const env = { ...baseEnv }

  env.NEXT_TEST_MODE = mode
  env.HEADLESS = 'true'

  // Clear conflicting bundler vars before setting the requested bundler.
  delete env.IS_TURBOPACK_TEST
  delete env.TURBOPACK_DEV
  delete env.TURBOPACK_BUILD
  delete env.IS_WEBPACK_TEST
  delete env.NEXT_RSPACK
  delete env.NEXT_TEST_USE_RSPACK

  if (opts.bundler === 'turbo') {
    env.IS_TURBOPACK_TEST = '1'
    if (mode === 'dev') env.TURBOPACK_DEV = '1'
    if (mode === 'start') env.TURBOPACK_BUILD = '1'
  } else if (opts.bundler === 'webpack') {
    env.IS_WEBPACK_TEST = '1'
  } else if (opts.bundler === 'rspack') {
    env.NEXT_RSPACK = '1'
    env.NEXT_TEST_USE_RSPACK = '1'
  }

  if (opts.experimental) {
    env.__NEXT_CACHE_COMPONENTS = 'true'
  }

  return env
}

function matchesStarterInputs(repoRoot, expectedHash, stormRun) {
  const currentHash = computeStarterInputsHash(repoRoot)
  if (!currentHash || currentHash === expectedHash || !stormRun) {
    return currentHash === expectedHash
  }

  // Starter manifests fingerprint run-tests.js in its entirety. Storm makes
  // the snapshot source the sandbox checkout's root commit, so use that
  // version of the runner to check the existing hash. File scheduling edits
  // can then reuse the starter, while every install input is still hashed
  // from the current checkout.
  const base = spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  if (base.status !== 0 || !/^[a-f0-9]+$/.test(base.stdout.trim())) {
    return false
  }
  const runner = spawnSync(
    'git',
    ['show', `${base.stdout.trim()}:run-tests.js`],
    { cwd: repoRoot }
  )
  if (runner.status !== 0) {
    return false
  }

  const hash = createHash('sha256')
  try {
    for (const file of STARTER_INPUT_FILES) {
      const content =
        file === 'run-tests.js'
          ? runner.stdout
          : fs.readFileSync(path.join(repoRoot, file))
      hash.update(file).update('\0').update(content).update('\0')
    }
  } catch {
    return false
  }
  return hash.digest('hex') === expectedHash
}

export function applyPrewarmedStarter(
  opts,
  env,
  manifestPath = STARTER_MANIFEST,
  repoRoot = process.cwd()
) {
  if (
    opts.bundler === 'rspack' ||
    env.NEXT_TEST_WASM ||
    env.NEXT_TEST_STARTER ||
    env.NEXT_TEST_PKG_PATHS ||
    !fs.existsSync(manifestPath)
  ) {
    return false
  }

  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    return false
  }

  if (
    !manifest ||
    typeof manifest.starterDir !== 'string' ||
    !Array.isArray(manifest.pkgPaths) ||
    manifest.pkgPaths.length === 0 ||
    typeof manifest.nativeDir !== 'string' ||
    typeof manifest.reactVersion !== 'string' ||
    typeof manifest.inputsHash !== 'string'
  ) {
    return false
  }

  const expectedReactVersion =
    env.NEXT_TEST_REACT_VERSION || nextjsReactPeerVersion
  if (expectedReactVersion !== manifest.reactVersion) {
    return false
  }

  if (!matchesStarterInputs(repoRoot, manifest.inputsHash, env.STORM_RUN)) {
    return false
  }

  if (!fs.existsSync(manifest.starterDir)) {
    return false
  }

  for (const entry of manifest.pkgPaths) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      typeof entry[1] !== 'string' ||
      !fs.existsSync(entry[1])
    ) {
      return false
    }
  }

  let hasNativeBinary = false
  try {
    hasNativeBinary = fs
      .readdirSync(manifest.nativeDir)
      .some((item) => item.endsWith('.node'))
  } catch {
    return false
  }
  if (!hasNativeBinary) {
    return false
  }

  env.NEXT_TEST_STARTER = manifest.starterDir
  env.NEXT_TEST_PKG_PATHS = JSON.stringify(manifest.pkgPaths)
  env.NEXT_TEST_NATIVE_DIR = manifest.nativeDir
  return true
}

function main() {
  let opts
  let resolvedTests = []
  try {
    opts = parseArgs(process.argv.slice(2))
    if (opts.tests.length > 0) {
      resolvedTests = resolveTestTargets(opts.tests, process.cwd())
    }
  } catch (err) {
    console.error(`[storm-run-tests] ${err.message}`)
    process.exit(2)
  }

  logHostInfo()

  const runArgs = ['run-tests.js']
  if (opts.testPattern) {
    runArgs.push('--test-pattern', opts.testPattern)
  } else if (opts.type) {
    runArgs.push('--type', opts.type)
  }
  if (opts.group) {
    runArgs.push('-g', opts.group)
  }
  if (opts.timingsData) {
    runArgs.push('--timings-data', opts.timingsData)
  }
  if (resolvedTests.length > 0) {
    runArgs.push(...resolvedTests)
  }

  let exitCode = 0
  for (const mode of opts.modes) {
    const env = buildEnv(opts, mode)
    if (env.NEXT_TEST_DIR) {
      fs.mkdirSync(env.NEXT_TEST_DIR, { recursive: true })
    }
    const reusedStarter = applyPrewarmedStarter(opts, env)

    console.log(
      `[storm-run-tests] mode=${mode}, bundler=${opts.bundler}${opts.experimental ? ', experimental' : ''}${opts.group ? `, group=${opts.group}` : ''}${resolvedTests.length > 0 ? `, explicitFiles=${resolvedTests.length}` : ''}${reusedStarter ? ', starter=snapshot' : ''}`
    )

    const res = spawnSync(process.execPath, runArgs, {
      env,
      stdio: 'inherit',
    })

    if (res.signal) {
      process.kill(process.pid, res.signal)
    }
    if ((res.status ?? 1) !== 0 && exitCode === 0) {
      exitCode = res.status ?? 1
    }
  }

  process.exit(exitCode)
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
  main()
}
