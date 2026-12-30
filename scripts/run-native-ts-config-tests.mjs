// @ts-check
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:os'

/** @type {import('node:child_process').ChildProcess | undefined} */
let runner
/** @type {NodeJS.Signals | undefined} */
let interrupted

// The CI runner signals this process, not its children. Let run-tests.js
// flush the output of the cancelled tests before this process exits.
/** @param {NodeJS.Signals} signal */
function forwardSignal(signal) {
  interrupted ??= signal
  runner?.kill(signal)
}
process.on('SIGINT', forwardSignal)
process.on('SIGTERM', forwardSignal)

for (const mode of ['dev', 'start']) {
  runner = spawn(process.execPath, ['run-tests.js', ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, NEXT_TEST_MODE: mode },
  })
  const [code, signal] = await once(runner, 'exit')
  runner = undefined

  const cancelled = interrupted ?? signal
  if (cancelled) {
    process.exitCode = 128 + constants.signals[cancelled]
    break
  }
  // Run both modes even if dev fails, but preserve a failing exit status.
  if (code) process.exitCode = code
}
