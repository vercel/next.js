import { join } from 'path'
import type { ChildProcess } from 'child_process'
import { NextInstance, FileRef, nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findPort,
  initNextServerScript,
  killApp,
  retry,
  waitFor,
} from 'next-test-utils'
import fs from 'fs-extra'
import glob from 'glob'
import stripAnsi from 'strip-ansi'
import { LONG_RUNNING_MS } from './src/pages/api/long-running'
import { once } from 'events'

const LOCAL_PORT_REGEX = /- Local:\s+https?:\/\/(?:\[[^\]]+\]|[^:\s]+):(\d+)/

// This suite drives server shutdown and asserts on connection refusal.
const fetchViaHTTPClose = (
  appPort: string | number,
  pathname: string
): Promise<Response> =>
  fetchViaHTTP(appPort, pathname, undefined, {
    headers: { connection: 'close' },
  })

const appDir = join(__dirname, './src')
let appPort: number
let app: ChildProcess
let currentExit: Promise<any> | undefined

function assertDefined<T>(value: T | void): asserts value is T {
  expect(value).toBeDefined()
}

async function launchChildServer(
  next: NextInstance,
  args: string[],
  readyPattern: RegExp = /✓ Ready|Ready in/i
): Promise<{ child: ChildProcess; port: number; exit: Promise<any> }> {
  let child!: ChildProcess
  let output = ''
  let parsedPort: number | undefined
  let readyMatched = false
  let settled = false
  let resolveReady!: () => void
  let rejectReady!: (err: Error) => void

  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = () => {
      if (!settled) {
        settled = true
        resolve()
      }
    }
    rejectReady = (err: Error) => {
      if (!settled) {
        settled = true
        reject(err)
      }
    }
  })

  const checkOutput = (msg: string) => {
    output += stripAnsi(msg)
    if (parsedPort === undefined) {
      const m = output.match(LOCAL_PORT_REGEX)
      if (m) parsedPort = Number(m[1])
    }
    if (!readyMatched && readyPattern.test(output)) {
      readyMatched = true
    }
    if (readyMatched && parsedPort !== undefined) {
      resolveReady()
    }
  }

  const exit = next
    .runCommand(args, {
      onStdout: checkOutput,
      onStderr: checkOutput,
      instance: (p) => {
        child = p
      },
    })
    .then(
      (res) => {
        if (!settled) {
          rejectReady(
            new Error(
              `Child server exited before becoming ready (code=${res.code}, signal=${res.signal}):\n${output}`
            )
          )
        }
        return res
      },
      (err) => {
        if (!settled) {
          rejectReady(err)
        }
        throw err
      }
    )

  await readyPromise
  return { child, port: parsedPort!, exit }
}

describe('Graceful Shutdown', () => {
  describe('development (next dev)', () => {
    const { next } = nextTestSetup({
      files: appDir,
      skipStart: true,
    })

    beforeEach(async () => {
      const { child, port, exit } = await launchChildServer(next, [
        'dev',
        '-p',
        '0',
      ])
      app = child
      appPort = port
      currentExit = exit
    })
    afterEach(async () => {
      try {
        await killApp(app)
      } catch {}
      await currentExit?.catch(() => {})
    })

    runTests(true)
  })
  ;(process.env.IS_TURBOPACK_TEST && !process.env.TURBOPACK_BUILD
    ? describe.skip
    : describe)('production (next start)', () => {
    const { next } = nextTestSetup({
      files: appDir,
      skipStart: true,
    })

    beforeAll(async () => {
      await next.build()
    })
    beforeEach(async () => {
      const { child, port, exit } = await launchChildServer(next, [
        'start',
        '-p',
        '0',
      ])
      app = child
      appPort = port
      currentExit = exit
    })
    afterEach(async () => {
      try {
        await killApp(app)
      } catch {}
      await currentExit?.catch(() => {})
    })

    runTests()
  })
  ;(process.env.IS_TURBOPACK_TEST && !process.env.TURBOPACK_BUILD
    ? describe.skip
    : describe)('production (standalone mode)', () => {
    const projectFiles: Record<string, string | FileRef> = {
      'next.config.mjs': `export default { output: 'standalone' }`,
    }

    for (const file of glob.sync('*', { cwd: appDir, dot: false })) {
      projectFiles[file] = new FileRef(join(appDir, file))
    }

    const { next } = nextTestSetup({
      files: projectFiles,
      dependencies: {
        swr: 'latest',
      },
      skipStart: true,
    })

    let serverFile: string

    beforeAll(async () => {
      const { exitCode } = await next.build()
      if (exitCode !== 0) {
        throw new Error(`Failed to build next: ${exitCode}`)
      }

      await fs.move(
        join(next.testDir, '.next/standalone'),
        join(next.testDir, 'standalone')
      )

      for (const file of await fs.readdir(next.testDir)) {
        if (file !== 'standalone') {
          await fs.remove(join(next.testDir, file))
        }
      }
      const files = glob.sync('**/*', {
        cwd: join(next.testDir, 'standalone/.next/server/pages'),
        dot: true,
      })

      for (const file of files) {
        if (file.endsWith('.json') || file.endsWith('.html')) {
          await fs.remove(join(next.testDir, '.next/server', file))
        }
      }

      serverFile = join(next.testDir, 'standalone/server.js')
    })

    beforeEach(async () => {
      // Standalone server.js uses `parseInt(process.env.PORT, 10) || 3000`, so
      // `PORT=0` would fall back to 3000. Pick a free port and retry on
      // EADDRINUSE if another parallel worker grabs it before bind().
      await retry(
        async () => {
          appPort = await findPort()
          app = await initNextServerScript(
            serverFile,
            /✓ Ready in/,
            {
              ...process.env,
              NEXT_EXIT_TIMEOUT_MS: '10',
              PORT: appPort.toString(),
            },
            /EADDRINUSE/,
            {
              cwd: next.testDir,
              shouldRejectOnError: true,
            }
          )
        },
        10_000,
        100,
        'start standalone server on free port'
      )
    })
    afterEach(() => killApp(app))

    runTests()
  })
})

function runTests(dev = false) {
  if (dev) {
    it('should shut down child immediately', async () => {
      const appKilledPromise = once(app, 'exit')

      await expect(
        fetchViaHTTP(appPort, '/api/long-running')
      ).resolves.toBeDefined()

      const resPromise = fetchViaHTTP(appPort, '/api/long-running')

      await waitFor(20)
      process.kill(app.pid!, 'SIGTERM')
      expect(app.exitCode).toBe(null)

      let start = Date.now()
      await expect(resPromise).rejects.toThrow()
      expect(Date.now() - start).toBeLessThan(LONG_RUNNING_MS)

      expect(app.exitCode).toBe(null)

      expect(await appKilledPromise).toEqual([0, null])
      expect(app.exitCode).toBe(0)
    })
  } else {
    // TODO: investigate this is constantly failing
    it.skip('should wait for requests to complete before exiting', async () => {
      const appKilledPromise = once(app, 'exit')

      let responseResolved = false
      const resPromise = fetchViaHTTP(appPort, '/api/long-running')
        .then((res) => {
          responseResolved = true
          return res
        })
        .catch(() => {})

      await waitFor(20)
      process.kill(app.pid!, 'SIGTERM')
      expect(app.exitCode).toBe(null)

      await waitFor(LONG_RUNNING_MS / 2)
      expect(app.exitCode).toBe(null)
      expect(responseResolved).toBe(false)

      const res = await resPromise
      assertDefined(res)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ hello: 'world' })

      expect(app.exitCode).toBe(null)
      expect(responseResolved).toBe(true)

      expect(await appKilledPromise).toEqual([0, null])
      expect(app.exitCode).toBe(0)
    })

    describe('should not accept new requests during shutdown cleanup', () => {
      it('should finish pending requests but refuse new ones', async () => {
        const appKilledPromise = once(app, 'exit')

        // Warm-up request so the server has fully booted and registered its
        // SIGTERM handler before we send the signal.
        await fetchViaHTTPClose(appPort, '/api/fast')

        const resPromise = fetchViaHTTPClose(appPort, '/api/long-running')

        await waitFor(100)
        process.kill(app.pid!, 'SIGTERM')
        expect(app.exitCode).toBe(null)

        await waitForAppToStartRefusingConnections(
          () => fetchViaHTTPClose(appPort, '/api/fast'),
          5000
        )

        await expect(resPromise).resolves.toBeDefined()
        const res = await resPromise
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ hello: 'world' })

        expect(await appKilledPromise).toEqual([143, null])
        expect(app.exitCode).toBe(143)
      })

      it('should stop accepting new requests when shutting down', async () => {
        const appKilledPromise = once(app, 'exit')

        // Warm-up request to ensure the server has fully booted and registered
        // its SIGTERM handler before we send the signal. Without this, CI runs
        // can occasionally race and exit via the default signal disposition
        // (signal=SIGTERM, code=null) instead of the graceful exit (code=143).
        await fetchViaHTTPClose(appPort, '/api/fast')

        process.kill(app.pid!, 'SIGTERM')
        expect(app.exitCode).toBe(null)

        await waitForAppToStartRefusingConnections(
          () => fetchViaHTTPClose(appPort, '/api/fast'),
          5000
        )

        expect(await appKilledPromise).toEqual([143, null])
        expect(app.exitCode).toBe(143)
      })
    })
  }
}

async function waitForAppToStartRefusingConnections(
  sendRequest: () => Promise<Response>,
  maxDuration: number
) {
  await retry(
    async () => {
      const err = await sendRequest().then(
        () => {
          throw new Error('Expected request to be refused')
        },
        (e) => e
      )
      // Global fetch rejects with `TypeError: fetch failed` and keeps the
      // socket error on `cause`.
      expect(err.cause?.code).toBe('ECONNREFUSED')
    },
    maxDuration,
    100,
    'wait for app to start rejecting connections'
  )
}
