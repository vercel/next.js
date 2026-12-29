// Preloaded into the Next.js processes. Records each worker thread exit that
// the test requested (exit code 42) once the main thread has handled it, so the
// test knows when the exit has been reported to Turbopack.
const fs = require('fs')
const path = require('path')
const { isMainThread } = require('worker_threads')

const signalDir = process.env.WORKER_EXIT_SIGNAL_DIR
const REQUESTED_EXIT_CODE = 42

if (isMainThread && signalDir) {
  process.on('worker', (worker) => {
    const id = `${process.pid}-${worker.threadId}`
    worker.on('exit', (code) => {
      if (code !== REQUESTED_EXIT_CODE) {
        return
      }
      // Runs after every `exit` listener of the worker, including the one
      // that reports the exit to Turbopack.
      setImmediate(() => {
        fs.appendFileSync(path.join(signalDir, 'exited'), `${id}\n`)
      })
    })
  })
}
