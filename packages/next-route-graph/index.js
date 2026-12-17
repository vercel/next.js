const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const run = promisify(execFile)

function openProject(dir) {
  return {
    async queryRoute(route, timeout) {
      const { stdout } = await run(
        process.execPath,
        [require.resolve('./cli'), 'query', 'traps', route, '--json'],
        {
          cwd: dir,
          timeout,
          killSignal: 'SIGKILL',
          maxBuffer: 1024 * 1024,
          encoding: 'utf8',
        }
      )
      return stdout
    },
  }
}

module.exports = { openProject }
