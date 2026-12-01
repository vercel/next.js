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
// 4. When `--group i/n` is given, computes this sandbox's deterministic slice via `run-tests.js --print-tests`,
//    sorts the slice longest-first by stored timings (avoiding long tail stragglers), and executes `run-tests.js`.

import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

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
    if (arg === '--mode') opts.mode = argv[++i]
    else if (arg === '--bundler') opts.bundler = argv[++i]
    else if (arg === '--type') opts.type = argv[++i]
    else if (arg === '--test-pattern') opts.testPattern = argv[++i]
    else if (arg === '--group' || arg === '-g') opts.group = argv[++i]
    else if (arg === '--timings-file') opts.timingsFile = argv[++i]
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

function stageTimings(timingsFile) {
  const target = path.resolve('test-timings.json')
  const source = path.resolve(timingsFile)
  if (!fs.existsSync(target) && fs.existsSync(source)) {
    fs.copyFileSync(source, target)
  }
  if (fs.existsSync(target)) {
    return JSON.parse(fs.readFileSync(target, 'utf8'))
  }
  return null
}

function selectGroupFiles(opts, env, timings) {
  const listArgs = ['run-tests.js']
  if (opts.testPattern) {
    listArgs.push('--test-pattern', opts.testPattern)
  } else if (opts.type) {
    listArgs.push('--type', opts.type)
  }
  if (timings) {
    listArgs.push('--timings', '--require-timings')
  }
  listArgs.push('-g', opts.group, '--print-tests')
  if (opts.tests.length > 0) {
    listArgs.push(...opts.tests)
  }

  const output = execFileSync(process.execPath, listArgs, {
    env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })

  const lines = output.split(/\r?\n/)
  const totalMatch = lines
    .map((line) => /^total:\s*(\d+)$/.exec(line))
    .find(Boolean)
  const expectedTotal = totalMatch ? Number(totalMatch[1]) : null

  const startIdx = lines.findIndex((line) => /Running tests:$/.test(line))
  const files =
    startIdx === -1
      ? []
      : lines
          .slice(startIdx + 1)
          .map((line) => line.trim())
          .filter((line) => /\.test\.(js|ts|tsx)$/.test(line))

  if (expectedTotal === 0 && files.length === 0) {
    console.log(
      `[storm-run-tests] Group ${opts.group} has 0 test files; nothing to run.`
    )
    return []
  }

  if (
    files.length === 0 ||
    (expectedTotal !== null && files.length !== expectedTotal)
  ) {
    console.error(
      `[storm-run-tests] Unexpected --print-tests output for group ${opts.group} (parsed ${files.length}, expected ${expectedTotal}):\n${output}`
    )
    process.exit(1)
  }

  // Sort longest-first so long test files start immediately across all TEST_CONCURRENCY workers.
  if (timings) {
    files.sort((a, b) => (timings[b] || 1) - (timings[a] || 1))
  }

  console.log(
    `[storm-run-tests] Group ${opts.group}: ${files.length} test files (mode=${opts.mode}, bundler=${opts.bundler}${opts.experimental ? ', experimental' : ''})`
  )
  return files
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  logHostInfo()
  const env = buildEnv(opts)
  const timings = stageTimings(opts.timingsFile)

  let runArgs
  if (opts.group) {
    const files = selectGroupFiles(opts, env, timings)
    if (files.length === 0) {
      process.exit(0)
    }
    runArgs = ['run-tests.js']
    if (opts.type) {
      runArgs.push('--type', opts.type)
    }
    runArgs.push(...files)
  } else {
    runArgs = ['run-tests.js']
    if (opts.testPattern) {
      runArgs.push('--test-pattern', opts.testPattern)
    } else if (opts.type) {
      runArgs.push('--type', opts.type)
    }
    if (opts.tests.length > 0) {
      runArgs.push(...opts.tests)
    }
  }

  const res = spawnSync(process.execPath, runArgs, {
    env,
    stdio: 'inherit',
  })

  if (res.signal) {
    process.kill(process.pid, res.signal)
  }
  process.exit(res.status ?? 1)
}

main()
