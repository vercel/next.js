const fs = require('fs')
const path = require('path')
const { threadId } = require('worker_threads')

module.exports = function exitLoader(source) {
  const value = source.trim()
  if (value === 'exit') {
    // Ends only this worker thread, in the middle of the task.
    process.exit(0)
  }
  if (value === 'exit-later') {
    // Records which worker thread ran this task, and ends that thread once the
    // test asks for it, after the task is done. The worker can't report this
    // exit itself, since no task is running anymore.
    const signalDir = process.env.WORKER_EXIT_SIGNAL_DIR
    fs.mkdirSync(signalDir, { recursive: true })
    fs.appendFileSync(
      path.join(signalDir, 'served'),
      `${process.pid}-${threadId}\n`
    )
    const timer = setInterval(() => {
      if (fs.existsSync(path.join(signalDir, 'exit-now'))) {
        clearInterval(timer)
        // A dedicated exit code tells this exit apart from a termination.
        process.exit(42)
      }
    }, 50)
  }

  return `export default ${JSON.stringify(value)}`
}
