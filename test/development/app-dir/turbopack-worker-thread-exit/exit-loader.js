const fs = require('fs')
const path = require('path')

module.exports = function exitLoader(source) {
  const value = source.trim()
  if (value === 'exit') {
    // Ends only this worker thread, in the middle of the task.
    process.exit(0)
  }
  if (value === 'exit-later') {
    // Ends only this worker thread, after its task is done. The worker can't
    // report this exit itself, since no task is running anymore.
    setTimeout(() => {
      fs.writeFileSync(path.join(__dirname, 'exited-later.marker'), '')
      process.exit(0)
    }, 500)
  }

  return `export default ${JSON.stringify(value)}`
}
