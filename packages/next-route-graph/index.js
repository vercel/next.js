const { execFile, spawnSync } = require('node:child_process')
const { createRequire } = require('node:module')
const { join } = require('node:path')
const { promisify } = require('node:util')
const run = promisify(execFile)
// The private preview is supplied by the application. Workspace installs
// must work without access to the engine's registry.
const version = '0.10.0'

function openProject(dir) {
  const fromProject = createRequire(join(dir, 'package.json'))
  let engine, binary
  try {
    engine = fromProject.resolve('@vercel/turbograph/package.json')
    const fromEngine = createRequire(engine)
    const native = `@vercel/turbograph-${process.platform}-${process.arch}`
    if (
      fromEngine(engine).version !== version ||
      fromEngine(native + '/package.json').version !== version
    ) {
      throw new Error(
        `@next/route-graph requires @vercel/turbograph ${version} and a matching native package.`
      )
    }
    binary = fromEngine.resolve(native + '/bin/turbograph')
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return
    throw err
  }

  return {
    async queryRoute(route, timeout) {
      const { stdout } = await run(
        binary,
        ['query', 'traps', route, '--json'],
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
    audit(args) {
      const result = spawnSync(binary, ['check', ...args], {
        cwd: dir,
        stdio: 'inherit',
      })
      if (result.error) throw result.error
      return result.status ?? 1
    },
  }
}

module.exports = { openProject }
