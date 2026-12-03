#!/usr/bin/env node
// Runs a Next.js test slice inside a Storm runner sandbox.
//
// Designed for horizontal scale-out with `storm exec --sandboxes <N>`:
//   storm exec --sandboxes 14 -- node scripts/storm/run-tests.mjs --group {sandbox+1}/{sandboxes} --type e2e
//
// Responsibilities inside each sandbox:
// 1. Prints the sandbox CPU model for visibility into host performance.
// 2. Stages `storm-test-timings.json` -> `test-timings.json` (gitignored) for balanced sharding.
// 3. Configures mode (`dev` | `start`), bundler (`turbo` | `webpack` | `rspack`), and experimental flags.
// 4. Resolves explicit test file/directory targets and invokes `run-tests.js` once with
//    read-only timings and longest-first ordering after group assignment.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const TEST_FILE_REGEX = /\.test\.(js|ts|tsx)$/
const IGNORED_DIRS = new Set(['node_modules', '.next'])
const DEFAULT_STARTER_MANIFEST = path.join(
  os.homedir(),
  '.cache',
  'storm-next',
  'starter.json'
)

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
    const absPath = path.resolve(repoRoot, target)
    const relPath = path.relative(repoRoot, absPath).split(path.sep).join('/')
    if (
      relPath === '..' ||
      relPath.startsWith('../') ||
      path.isAbsolute(relPath)
    ) {
      throw new Error(`Test path must be inside the repository: ${target}`)
    }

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

function readValue(argv, index, flag) {
  const value = argv[index]
  if (value === undefined) {
    console.error(`Missing value for ${flag}`)
    process.exit(2)
  }
  return value
}

function parseArgs(argv) {
  const opts = {
    mode: 'dev',
    bundler: 'turbo',
    type: undefined,
    testPattern: undefined,
    group: undefined,
    timingsFile: 'storm-test-timings.json',
    experimental: false,
    tests: [],
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--mode') opts.mode = readValue(argv, ++i, arg)
    else if (arg === '--bundler') opts.bundler = readValue(argv, ++i, arg)
    else if (arg === '--type') opts.type = readValue(argv, ++i, arg)
    else if (arg === '--test-pattern')
      opts.testPattern = readValue(argv, ++i, arg)
    else if (arg === '--group' || arg === '-g')
      opts.group = readValue(argv, ++i, arg)
    else if (arg === '--timings-file')
      opts.timingsFile = readValue(argv, ++i, arg)
    else if (arg === '--experimental') opts.experimental = true
    else if (arg === '--') {
      opts.tests.push(...argv.slice(i + 1))
      break
    } else if (arg.startsWith('-')) {
      console.error(`Unknown option: ${arg}`)
      process.exit(2)
    } else {
      opts.tests.push(arg)
    }
  }

  if (!['dev', 'start'].includes(opts.mode)) {
    console.error(`Invalid --mode "${opts.mode}" (expected "dev" or "start")`)
    process.exit(2)
  }
  if (!['turbo', 'webpack', 'rspack'].includes(opts.bundler)) {
    console.error(
      `Invalid --bundler "${opts.bundler}" (expected "turbo", "webpack", or "rspack")`
    )
    process.exit(2)
  }

  return opts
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

function buildEnv(opts) {
  const env = { ...process.env }

  env.NEXT_TEST_MODE = opts.mode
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
    if (opts.mode === 'dev') env.TURBOPACK_DEV = '1'
    if (opts.mode === 'start') env.TURBOPACK_BUILD = '1'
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

export function applyPrewarmedStarter(
  opts,
  env,
  manifestPath = DEFAULT_STARTER_MANIFEST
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
    typeof manifest.reactVersion !== 'string'
  ) {
    return false
  }

  if (
    env.NEXT_TEST_REACT_VERSION &&
    env.NEXT_TEST_REACT_VERSION !== manifest.reactVersion
  ) {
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

function stageTimings(timingsFile) {
  const target = path.resolve('test-timings.json')
  const source = path.resolve(timingsFile)
  if (!fs.existsSync(target) && fs.existsSync(source)) {
    fs.copyFileSync(source, target)
  }
  return fs.existsSync(target)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  let resolvedTests = []
  if (opts.tests.length > 0) {
    try {
      resolvedTests = resolveTestTargets(opts.tests, process.cwd())
    } catch (err) {
      console.error(`[storm-run-tests] ${err.message}`)
      process.exit(2)
    }
  }

  logHostInfo()
  const env = buildEnv(opts)
  if (env.NEXT_TEST_DIR) {
    fs.mkdirSync(env.NEXT_TEST_DIR, { recursive: true })
  }
  const reusedStarter = applyPrewarmedStarter(opts, env)
  const hasTimings = stageTimings(opts.timingsFile)

  const runArgs = ['run-tests.js']
  if (opts.testPattern) {
    runArgs.push('--test-pattern', opts.testPattern)
  } else if (opts.type) {
    runArgs.push('--type', opts.type)
  }
  if (opts.group) {
    if (hasTimings) {
      runArgs.push(
        '--timings',
        '--require-timings',
        '--no-update-timings',
        '--sort-longest-first'
      )
    }
    runArgs.push('-g', opts.group)
  }
  if (resolvedTests.length > 0) {
    runArgs.push(...resolvedTests)
  }

  console.log(
    `[storm-run-tests] mode=${opts.mode}, bundler=${opts.bundler}${opts.experimental ? ', experimental' : ''}${opts.group ? `, group=${opts.group}` : ''}${resolvedTests.length > 0 ? `, explicitFiles=${resolvedTests.length}` : ''}${reusedStarter ? ', starter=snapshot' : ''}`
  )

  const res = spawnSync(process.execPath, runArgs, {
    env,
    stdio: 'inherit',
  })

  if (res.signal) {
    process.kill(process.pid, res.signal)
  }
  process.exit(res.status ?? 1)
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
