#!/usr/bin/env node
// Local launcher for running Next.js test suites horizontally across Storm runner sandboxes.
//
// Examples:
//   pnpm test-storm --sandboxes 14 --type e2e
//   pnpm test-storm --sandboxes 14 --test-pattern "^test/(development|e2e)/"
//   pnpm test-storm --sandboxes 16 --mode dev --type development --timings-file dev-timings.json
//   pnpm test-storm --sandboxes 5 --test-pattern "^test/e2e/.*(cache-components|use-cache)"
//   pnpm test-storm --sandboxes 4 --mode dev --mode start --bundler turbo --type e2e
//   pnpm test-storm test/e2e/app-dir/actions/
//   pnpm test-storm --plan-only --sandboxes 14 --type e2e

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import yargs from 'yargs'
import {
  normalizeModes,
  resolveTestTargets,
  toRepoRelativePath,
  VALID_BUNDLERS,
} from './run-tests.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(scriptDir, '../..')

const STORM_STRING_OPTIONS = {
  sandboxes: {
    type: 'string',
    requiresArg: true,
    describe: 'Run across N runner sandboxes in parallel (1-32)',
  },
  'keep-sandbox': {
    type: 'string',
    requiresArg: true,
    describe: 'Keep runner sandbox alive after exit (e.g. 30m)',
  },
  config: {
    type: 'string',
    requiresArg: true,
    describe: 'Path to storm config file',
  },
  scope: {
    type: 'string',
    requiresArg: true,
    describe: 'Override Vercel team scope',
  },
  project: {
    alias: 'p',
    type: 'string',
    requiresArg: true,
    describe: 'Override Vercel project',
  },
  credential: {
    type: 'string',
    requiresArg: true,
    describe:
      'Credential source (mint | vercel-token | vercel-oidc | github-actions)',
  },
  runner: {
    type: 'string',
    requiresArg: true,
    describe: 'Override runner (launch-machine)',
  },
}

const STORM_BOOL_OPTIONS = {
  'plan-only': {
    type: 'boolean',
    describe: 'Print the run plan without starting sandboxes',
  },
  'show-output': {
    type: 'boolean',
    describe: 'Stream step output (and shared snapshot build output)',
  },
  'show-failures': {
    type: 'boolean',
    describe: 'Print failed test details and sandbox log tails on failure',
  },
  'require-snapshot': {
    type: 'boolean',
    describe: 'Fail on a snapshot miss instead of building a snapshot',
  },
  verbose: {
    type: 'boolean',
    describe: 'Verbose Storm output',
  },
}

const STORM_NEGATABLE_BOOLS = new Set(['show-failures', 'require-snapshot'])

const TEST_STRING_OPTIONS = {
  mode: {
    type: 'string',
    requiresArg: true,
    describe:
      'Test mode: dev or start; repeatable to run both in one sandbox build (default: dev)',
  },
  bundler: {
    type: 'string',
    requiresArg: true,
    describe: 'Bundler: turbo, webpack, or rspack (default: turbo)',
  },
  type: {
    type: 'string',
    requiresArg: true,
    describe: 'Test suite type: e2e, development, or production',
  },
  'test-pattern': {
    type: 'string',
    requiresArg: true,
    describe: 'Regex matched against repo-relative test paths',
  },
  'timings-file': {
    type: 'string',
    requiresArg: true,
    describe:
      'Balance shards and run long files first using a JSON map of test paths to seconds',
  },
}

const TEST_BOOL_OPTIONS = {
  experimental: {
    type: 'boolean',
    describe: 'Enable __NEXT_CACHE_COMPONENTS=true',
  },
}

function createParser(argv) {
  return yargs(argv)
    .scriptName('pnpm test-storm')
    .usage('Usage: $0 [storm options] [test options] [test paths...]')
    .parserConfiguration({
      'populate--': true,
      'camel-case-expansion': false,
      'dot-notation': false,
      'parse-numbers': false,
    })
    .options({
      ...STORM_STRING_OPTIONS,
      ...STORM_BOOL_OPTIONS,
      ...TEST_STRING_OPTIONS,
      ...TEST_BOOL_OPTIONS,
    })
    .group(
      [
        ...Object.keys(STORM_STRING_OPTIONS),
        ...Object.keys(STORM_BOOL_OPTIONS),
      ],
      'Storm options (forwarded to `storm exec`):'
    )
    .group(
      [...Object.keys(TEST_STRING_OPTIONS), ...Object.keys(TEST_BOOL_OPTIONS)],
      'Test options (forwarded to scripts/storm/run-tests.mjs):'
    )
    .example(
      '$0 --sandboxes 14 --type e2e',
      'Fan out e2e tests across 14 sandboxes'
    )
    .example(
      '$0 --sandboxes 4 --mode dev --mode start --test-pattern "^test/e2e/filesystem-cache/"',
      'Run both dev and start modes in a single build'
    )
    .example(
      '$0 test/e2e/app-dir/no-duplicate-headers-next-config/no-duplicate-headers-next-config.test.ts',
      'Run a single test file'
    )
    .strictOptions()
    .version(false)
    .help(false)
    .exitProcess(false)
    .fail((msg, err) => {
      throw err ?? new Error(msg)
    })
}

function lastString(value) {
  return Array.isArray(value) ? value[value.length - 1] : value
}

export function buildStormInvocation(argv, repoRoot = REPO_ROOT) {
  const parsed = createParser(argv).parse()
  const stormArgs = ['exec']
  const testArgs = []

  for (const name of Object.keys(STORM_STRING_OPTIONS)) {
    const value = lastString(parsed[name])
    if (value !== undefined) {
      stormArgs.push(`--${name}`, value)
    }
  }

  for (const name of Object.keys(STORM_BOOL_OPTIONS)) {
    const value = parsed[name]
    if (value === true) {
      stormArgs.push(`--${name}`)
    } else if (value === false && STORM_NEGATABLE_BOOLS.has(name)) {
      stormArgs.push(`--${name}=false`)
    }
  }

  if (parsed.mode !== undefined) {
    const rawModes = Array.isArray(parsed.mode) ? parsed.mode : [parsed.mode]
    for (const mode of normalizeModes(rawModes)) {
      testArgs.push('--mode', mode)
    }
  }

  for (const name of ['bundler', 'type', 'test-pattern']) {
    const value = lastString(parsed[name])
    if (value !== undefined) {
      if (name === 'bundler' && !VALID_BUNDLERS.includes(value)) {
        throw new Error(
          `Invalid --bundler "${value}" (expected "turbo", "webpack", or "rspack")`
        )
      }
      testArgs.push(`--${name}`, value)
    }
  }

  const timingsFile = lastString(parsed['timings-file'])
  if (timingsFile !== undefined) {
    const timings = JSON.parse(
      fs.readFileSync(path.resolve(repoRoot, timingsFile), 'utf8')
    )
    if (
      !timings ||
      typeof timings !== 'object' ||
      Array.isArray(timings) ||
      Object.values(timings).some(
        (duration) =>
          typeof duration !== 'number' ||
          !Number.isFinite(duration) ||
          duration < 0
      )
    ) {
      throw new Error(`Expected test timings in seconds in ${timingsFile}`)
    }
    // Storm sends the command arguments to every sandbox. Compress the map
    // so a full suite's timings fit in a single argument.
    testArgs.push(
      '--timings-data',
      gzipSync(JSON.stringify(timings)).toString('base64url')
    )
  }

  if (parsed.experimental === true) {
    testArgs.push('--experimental')
  }

  const usedDoubleDash = Array.isArray(parsed['--'])
  const positionalTests = [
    ...parsed._.map(String),
    ...(parsed['--'] ?? []).map(String),
  ]

  if (positionalTests.length > 0) {
    resolveTestTargets(positionalTests, repoRoot)
    const normalizedTargets = positionalTests.map((target) =>
      toRepoRelativePath(target, repoRoot)
    )
    if (
      usedDoubleDash ||
      normalizedTargets.some((target) => target.startsWith('-'))
    ) {
      testArgs.push('--', ...normalizedTargets)
    } else {
      testArgs.push(...normalizedTargets)
    }
  }

  if (parsed.sandboxes !== undefined) {
    testArgs.unshift('--group', '{sandbox+1}/{sandboxes}')
  }

  // An executable path lets Storm start the sandbox command without a
  // separate PATH lookup. Windows launch-machine runs still need Node.
  const runnerCommand =
    process.platform === 'win32'
      ? ['node', 'scripts/storm/run-tests.mjs']
      : ['./scripts/storm/run-tests.mjs']

  return {
    finalArgs: [...stormArgs, '--', ...runnerCommand, ...testArgs],
  }
}

function wantsHelp(argv) {
  const doubleDash = argv.indexOf('--')
  const flags = doubleDash === -1 ? argv : argv.slice(0, doubleDash)
  return flags.includes('--help') || flags.includes('-h')
}

function main() {
  const argv = process.argv.slice(2)
  if (argv.length === 0 || wantsHelp(argv)) {
    createParser([]).showHelp('log')
    process.exit(0)
  }

  let invocation
  try {
    invocation = buildStormInvocation(argv, REPO_ROOT)
  } catch (err) {
    console.error(err.message)
    process.exit(2)
  }

  const res = spawnSync('storm', invocation.finalArgs, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  })

  if (res.error) {
    if (res.error.code === 'ENOENT') {
      console.error(
        'Could not find `storm` on PATH. Install it with `bin install storm`.'
      )
      process.exit(127)
    }
    throw res.error
  }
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
