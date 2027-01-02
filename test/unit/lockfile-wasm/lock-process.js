// Runs the built `Lockfile` in its own process, because OS locks are held per
// process. Usage: lock-process.js <native|wasm> <lockfile path>
const [, , kind, lockfilePath] = process.argv

async function main() {
  if (kind === 'wasm') {
    // The unit test jobs have no WASM build. The lock only needs to know that
    // the native lock functions are unavailable.
    const swcPath = require.resolve('next/dist/build/swc')
    require.cache[swcPath] = {
      id: swcPath,
      filename: swcPath,
      loaded: true,
      exports: { getBindingsSync: () => ({ isWasm: true }) },
    }
  } else {
    const { loadBindings } = require('next/dist/build/swc')
    const bindings = await loadBindings()
    if (bindings.isWasm) throw new Error('expected native bindings')
  }

  const { Lockfile } = require('next/dist/build/lockfile')
  let lockfile

  process.on('message', async (message) => {
    if (message === 'acquire') {
      try {
        lockfile = Lockfile.tryAcquire(lockfilePath, {
          content: JSON.stringify({ pid: process.pid, kind }),
        })
        process.send(lockfile ? 'acquired' : 'contended')
      } catch (error) {
        process.send(`error: ${error.message}`)
      }
    } else if (message === 'unlock') {
      await lockfile.unlock()
      process.send('unlocked')
    } else if (message === 'exit') {
      process.exit(0)
    }
  })
  process.send('ready')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
