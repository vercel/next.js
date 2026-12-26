const { Telemetry } = require(process.argv[2])
const telemetry = new Telemetry({
  projectDir: process.cwd(),
  distDir: process.argv[3],
  skipNotify: true,
})
if (process.argv[4] === 'persisted') telemetry.setEnabled(false)
telemetry.record({ eventName: 'DETACHED_FLUSH_TEST', payload: {} }, true)
telemetry.flushDetached({ mode: 'dev', events: null })
