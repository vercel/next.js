const { appendFileSync } = require('node:fs')
const { performance } = require('node:perf_hooks')

const jestConfigPath = require.resolve('jest-config', {
  paths: [require.resolve('jest/package.json')],
})
const { defaults } = require(jestConfigPath)
const runJest = require(
  require.resolve(defaults.testRunner, {
    paths: [jestConfigPath],
  })
)

let startedFirstFile = false

function reportStartup(fileSetupStart, fileSetupEnd, fileSetupOk) {
  const mark = (name) =>
    performance.getEntriesByName(`jest/${name}`, 'mark').at(-1)?.startTime

  const cliStart = mark('runCLI:start')
  if (cliStart === undefined) return

  const hasteStart = mark('buildContextsAndHasteMaps:start')
  const hasteEnd = mark('buildContextsAndHasteMaps:end')
  const discoveryEnd = mark('getTestPaths:end')
  const globalSetupStart = mark('globalSetup:start')
  const globalSetupEnd = mark('globalSetup:end')
  const hasteLabel =
    performance.getEntriesByName('storm/jestHasteDelta', 'mark').length > 0
      ? 'Jest Haste index (snapshot delta)'
      : 'Jest Haste index'
  const spans = [
    ['Jest CLI startup', 0, cliStart],
    ['Jest configuration', cliStart, hasteStart],
    [hasteLabel, hasteStart, hasteEnd],
    ['Jest test discovery', hasteEnd, discoveryEnd],
    ['Jest test ordering', discoveryEnd, globalSetupStart],
    ['Jest global setup', globalSetupStart, globalSetupEnd],
    ['Jest runner setup', globalSetupEnd, fileSetupStart],
    ['First test file setup', fileSetupStart, fileSetupEnd, fileSetupOk],
  ]

  try {
    const { version, testEvents } = JSON.parse(process.env.STORM_RUN)
    if (version !== 3 || typeof testEvents !== 'string' || !testEvents) {
      return
    }
    const lines = []
    for (const [label, start, end, ok = true] of spans) {
      if (start === undefined || end === undefined || end < start) continue
      lines.push(
        JSON.stringify({
          kind: 'setup-finished',
          file: '',
          worker: 0,
          resource: 'jest',
          label,
          at: performance.timeOrigin + end,
          ms: end - start,
          ok,
        })
      )
    }
    appendFileSync(testEvents, lines.join('\n') + '\n')
  } catch {
    // Timing data is best-effort and must never affect the test run.
  }
}

module.exports = function stormJestRunner(
  globalConfig,
  config,
  environment,
  ...args
) {
  let fileSetupStart = startedFirstFile ? undefined : performance.now()
  startedFirstFile = true
  // Jest 29 keeps Circus handlers outside the test environment. Forward its
  // environment events to the handlers installed by Storm's setup file.
  const handlers = []
  environment.global[Symbol.for('EVENT_HANDLERS')] = handlers
  const handleTestEvent = environment.handleTestEvent?.bind(environment)
  environment.handleTestEvent = (event, state) => {
    const fileSetupEnd =
      event.name === 'run_start' && fileSetupStart !== undefined
        ? performance.now()
        : undefined
    const result = handleTestEvent?.(event, state)
    for (const handler of handlers) {
      handler(event, state)
    }
    if (fileSetupStart !== undefined && fileSetupEnd !== undefined) {
      reportStartup(fileSetupStart, fileSetupEnd, true)
      fileSetupStart = undefined
    }
    return result
  }

  const result = runJest(globalConfig, config, environment, ...args)
  if (fileSetupStart === undefined) return result

  return result.catch((error) => {
    if (fileSetupStart !== undefined) {
      reportStartup(fileSetupStart, performance.now(), false)
    }
    throw error
  })
}
