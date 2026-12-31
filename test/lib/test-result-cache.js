//@ts-check

const fs = require('fs')

// --- Test profile and result caching ---
// On CI retry attempts, skip tests that already passed. The passed-tests file is
// restored by the actions cache on GitHub Actions, and from checkpoints on
// Vercel CI (see `test-checkpoints.js`).
// A job can run the same file in multiple modes, browsers, or emulated
// devices. Only reuse a passing result in the variant that recorded it.
/**
 * @param {string} file
 * @param {Record<string, string | undefined>} [env]
 */
function passedTestKey(file, env = process.env) {
  const mode = env.NEXT_TEST_MODE || 'default'
  const browser = env.BROWSER_NAME || 'chrome'
  const device = env.DEVICE_NAME || ''
  return `${mode}:${browser}:${device}:${file}`
}

class TestProfile {
  // Env vars that always affect test behavior (non-NEXT prefixed).
  static EXTRA_ENV_VARS = [
    'IS_WEBPACK_TEST',
    'IS_TURBOPACK_TEST',
    'TURBOPACK_DEV',
    'TURBOPACK_BUILD',
    'BROWSER_NAME',
    'DEVICE_NAME',
  ]

  // NEXT_* / __NEXT* vars that are operational, not behavioral.
  static IGNORED_VARS = new Set([
    'NEXT_TELEMETRY_DISABLED',
    'NEXT_TEST_JOB',
    'NEXT_JUNIT_TEST_REPORT',
    'NEXT_TEST_PREFER_OFFLINE',
    'NEXT_CI_RUNNER',
    'NEXT_E2E_TEST_TIMEOUT',
    'NEXT_TURBOPACK_IO_CONCURRENCY',
    'NEXT_TEST_PASSED_FILE',
    'NEXT_TEST_CHECKPOINTS',
    'NEXT_TEST_CHECKPOINT_INTERVAL_MS',
    'NEXT_TEST_BROWSER_WS_ENDPOINT',
    'NEXT_TEST_SKIP_SHARED_BROWSER',
    'TURBO_TASKS_AVAILABLE_PARALLELISM',
  ])

  // All key=value pairs identifying this test profile, sorted by key.
  // Used for the diagnostic `log()` output and as part of the checkpoint key.
  // Computed once at construction from a snapshot of process.env. The actual
  // cache key for the GitHub workflow is `input_step_key` (see
  // `.github/workflows/build_reusable.yml`).
  entries
  // NEXT_*/__NEXT* vars that matched the pattern but were ignored.
  ignoredVars
  cachingEnabled

  constructor({
    group = '',
    type = '',
    testPattern = '',
    runCount = 1,
    useCheckpoints = false,
  } = {}) {
    this.cachingEnabled = !!(
      process.env.CI &&
      (process.env.GITHUB_SHA || useCheckpoints) &&
      !process.env.NEXT_FLAKE_DETECTION &&
      !process.env.NEXT_TEST_SKIP_RESULT_CACHE &&
      runCount === 1
    )

    // Snapshot env at construction time so dynamic vars set during the run
    // (e.g. NEXT_TEST_STARTER, NEXT_TEST_PKG_PATHS) don't pollute the key.
    const env = { ...process.env }

    // Collect env vars that affect test behavior
    const vars = new Map()
    for (const v of TestProfile.EXTRA_ENV_VARS) {
      if (env[v]) vars.set(v, env[v])
    }
    const ignored = []
    for (const key of Object.keys(env)) {
      if (
        (key.startsWith('NEXT_') || key.startsWith('__NEXT')) &&
        !key.startsWith('NEXT_SKIP_')
      ) {
        if (TestProfile.IGNORED_VARS.has(key)) {
          ignored.push(key)
        } else {
          vars.set(key, env[key])
        }
      }
    }
    this.ignoredVars = ignored.sort()

    // Build the single sorted entries list used for hashing, logging, and descriptions.
    const branch =
      process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || ''
    const map = new Map([
      ['os', process.platform],
      ['branch', branch],
      ['sha', process.env.GITHUB_SHA || ''],
      ['node', process.versions.node.split('.')[0]],
    ])
    if (group) map.set('group', group)
    if (type) map.set('type', type)
    if (testPattern) map.set('testPattern', testPattern)
    for (const [k, v] of [...vars.entries()].sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      map.set(k, v)
    }
    this.entries = [...map.entries()]
  }

  get description() {
    return this.entries
      .map(([k, v]) => (k === 'sha' ? `sha=${v?.slice(0, 10)}` : `${k}=${v}`))
      .join(' | ')
  }

  log() {
    console.log(`\nTest profile:`)
    for (const [k, v] of this.entries) {
      console.log(`  ${k}=${k === 'sha' ? v?.slice(0, 10) : v}`)
    }
    if (this.ignoredVars.length > 0) {
      console.log(`  Ignored: ${this.ignoredVars.join(', ')}`)
    }
    console.log(`  Caching: ${this.cachingEnabled ? 'enabled' : 'disabled'}`)
    console.log('')
  }

  // Read the passed-tests file (restored from cache by the workflow
  // before this script runs, or from checkpoints). Returns a Set of
  // passedTestKey keys. Empty Set on miss / parse error — best-effort by
  // design.
  loadPassedTests() {
    if (!this.cachingEnabled) return new Set()
    const file = process.env.NEXT_TEST_PASSED_FILE
    if (!file) return new Set()
    try {
      const data = fs.readFileSync(file, 'utf8')
      // The file is created (in append mode) before any test runs, so it's
      // empty when no test passed (or none ran at all) in the earlier
      // attempt.
      if (data === '') {
        return new Set()
      }
      // Every entry ends with '\0', so what follows the last one is either
      // empty or a partial entry from a hard kill mid-append. Drop it.
      return new Set(data.split('\0').slice(0, -1))
    } catch (err) {
      // ENOENT is the normal "no prior attempt" path — silent.
      if (err && err.code !== 'ENOENT') {
        console.log(`Test result cache: failed to load (${err.message})`)
      }
      return new Set()
    }
  }
}

module.exports = {
  passedTestKey,
  TestProfile,
}
