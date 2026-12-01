#!/usr/bin/env node
// Local launcher for running Next.js test suites horizontally across Storm runner sandboxes.
//
// Examples:
//   pnpm test-storm --sandboxes 14 --type e2e
//   pnpm test-storm --sandboxes 14 --test-pattern "^test/(development|e2e)/"
//   pnpm test-storm --sandboxes 5 --test-pattern "^test/e2e/.*(cache-components|use-cache)"
//   pnpm test-storm --sandboxes 4 --mode start --bundler turbo --type e2e
//   pnpm test-storm test/e2e/app-dir/actions/
//   pnpm test-storm --plan-only --sandboxes 14 --type e2e

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveTestTargets } from './run-tests.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../..')

const STORM_VALUE_FLAGS = new Set([
  '--sandboxes',
  '--config',
  '--scope',
  '--project',
  '-p',
  '--credential',
  '--keep-sandbox',
  '--runner',
])
const STORM_BOOL_FLAGS = new Set([
  '--plan-only',
  '--show-output',
  '--show-failures',
  '--show-failures=false',
  '--require-snapshot',
  '--require-snapshot=false',
  '--verbose',
])

const TEST_VALUE_FLAGS = new Set([
  '--mode',
  '--bundler',
  '--type',
  '--test-pattern',
])
const TEST_BOOL_FLAGS = new Set(['--experimental'])
const BUILD_BOOL_FLAGS = new Set(['--fast-bundle'])

function printHelp() {
  console.log(`Usage: pnpm test-storm [storm options] [build options] [test options] [test paths...]

Storm options (forwarded to \`storm exec\`):
  --sandboxes <N>       Run across N runner sandboxes in parallel (1-32)
  --plan-only           Print the run plan without starting sandboxes
  --keep-sandbox <dur>  Keep runner sandbox alive after exit (e.g. 30m)
  --show-output         Stream step output (and shared snapshot build output)
  --show-failures       Print failed test details and sandbox log tails on failure
  --require-snapshot    Fail on a snapshot miss instead of building a snapshot
  --verbose             Verbose Storm output
  --config <path>       Path to storm config file
  --scope <team>        Override Vercel team scope
  --project <name>      Override Vercel project
  --credential <src>    Credential source (mint | vercel-token | vercel-oidc | github-actions)
  --runner <kind>       Override runner (launch-machine)

Opt-in fast build options (apply to packages/next/src/ incremental builds):
  --fast-bundle         Only rebuild the 3-5 Rspack runtime bundles matching --mode/--bundler/--experimental (instead of all 18)

Test options (forwarded to scripts/storm/run-tests.mjs):
  --mode <dev|start>              Test mode (default: dev)
  --bundler <turbo|webpack|rspack> Bundler (default: turbo)
  --type <e2e|development|production> Test suite type
  --test-pattern <regex>          Regex matched against repo-relative test paths
  --experimental                  Enable __NEXT_CACHE_COMPONENTS=true

Examples:
  pnpm test-storm --sandboxes 14 --type e2e
  pnpm test-storm --fast-bundle --sandboxes 8 --test-pattern "^test/development/acceptance-app/"
  pnpm test-storm --sandboxes 5 --test-pattern "^test/e2e/.*(cache-components|use-cache)"
  pnpm test-storm test/e2e/app-dir/no-duplicate-headers-next-config/no-duplicate-headers-next-config.test.ts`)
}

function main() {
  const argv = process.argv.slice(2)
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    printHelp()
    process.exit(0)
  }

  const stormArgs = ['exec']
  const testArgs = []
  const positionalTests = []
  let hasSandboxes = false
  let fastBundle = false
  let mode = 'dev'
  let bundler = 'turbo'
  let experimental = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (STORM_VALUE_FLAGS.has(arg)) {
      const value = argv[++i]
      if (value === undefined) {
        console.error(`Missing value for ${arg}`)
        process.exit(2)
      }
      if (arg === '--sandboxes') hasSandboxes = true
      stormArgs.push(arg, value)
    } else if (STORM_BOOL_FLAGS.has(arg)) {
      stormArgs.push(arg)
    } else if (BUILD_BOOL_FLAGS.has(arg)) {
      if (arg === '--fast-bundle') fastBundle = true
    } else if (TEST_VALUE_FLAGS.has(arg)) {
      const value = argv[++i]
      if (value === undefined) {
        console.error(`Missing value for ${arg}`)
        process.exit(2)
      }
      if (arg === '--mode') mode = value
      if (arg === '--bundler') bundler = value
      testArgs.push(arg, value)
    } else if (TEST_BOOL_FLAGS.has(arg)) {
      if (arg === '--experimental') experimental = true
      testArgs.push(arg)
    } else if (arg === '--') {
      const rest = argv.slice(i + 1)
      positionalTests.push(...rest)
      testArgs.push('--', ...rest)
      break
    } else if (arg.startsWith('-')) {
      console.error(`Unknown option: ${arg}`)
      process.exit(2)
    } else {
      positionalTests.push(arg)
      testArgs.push(arg)
    }
  }

  if (positionalTests.length > 0) {
    try {
      resolveTestTargets(positionalTests, REPO_ROOT)
    } catch (err) {
      console.error(err.message)
      process.exit(2)
    }
  }

  if (hasSandboxes) {
    testArgs.unshift('--group', '{sandbox+1}/{sandboxes}')
  }

  const env = { ...process.env }
  if (fastBundle) {
    env.STORM_NEXT_FAST_BUNDLE = '1'
    env.STORM_NEXT_MODE = mode
    env.STORM_NEXT_BUNDLER = bundler
    if (experimental) env.STORM_NEXT_EXPERIMENTAL = '1'
  }

  const stormBin = path.join(REPO_ROOT, 'node_modules/.bin/storm')
  const finalArgs = [
    ...stormArgs,
    '--',
    'node',
    'scripts/storm/run-tests.mjs',
    ...testArgs,
  ]

  const res = spawnSync(stormBin, finalArgs, {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  })

  if (res.signal) {
    process.kill(process.pid, res.signal)
  }
  process.exit(res.status ?? 1)
}

main()
