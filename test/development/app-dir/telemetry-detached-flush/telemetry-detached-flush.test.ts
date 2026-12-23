import { once } from 'events'
import { existsSync, readdirSync } from 'fs'
import { createServer, type ServerResponse } from 'http'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findAllTelemetryEvents,
  findPort,
  retry,
} from 'next-test-utils'

describe.each(['enabled', 'config'])(
  'telemetry detached-flush before readiness (%s)',
  (setting) => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
      env: {
        CI: '1',
        NEXT_TELEMETRY_DEBUG: '1',
        NEXT_TELEMETRY_DISABLED: '',
        NEXT_TEST_DISABLE_TELEMETRY_IN_CONFIG: setting === 'config' ? '1' : '',
        NEXT_TEST_FAIL_DEV_STARTUP: '1',
        NODE_OPTIONS: '--require ./track-worker.cjs',
      },
    })

    it('does not flush when startup fails before telemetry settings are received', async () => {
      const { code, stderr } = await next.runCommand(['dev', next.testDir])

      expect(code).toBe(1)
      expect(stderr).toContain(
        'Intentional startup failure after config evaluation'
      )
      expect(await next.readFile('startup-config-loaded')).toBe(
        setting === 'config' ? '1' : ''
      )
      expect(existsSync(path.join(next.testDir, 'flush-worker-started'))).toBe(
        false
      )
      expect(
        findAllTelemetryEvents(stderr, 'NEXT_CLI_SESSION_STOPPED')
      ).toHaveLength(0)
      expect(existsSync(path.join(next.testDir, 'flush-loaded-config'))).toBe(
        false
      )
    })
  }
)

describe.each(['enabled', 'env', 'config'])(
  'telemetry detached-flush (%s)',
  (setting) => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
      env: {
        CI: '1',
        NEXT_TELEMETRY_DEBUG: '1',
        NEXT_TELEMETRY_DISABLED: '',
        NEXT_TEST_DISABLE_TELEMETRY_IN_CONFIG: setting === 'config' ? '1' : '',
        NODE_OPTIONS: '--require ./track-worker.cjs',
      },
    })

    beforeAll(async () => {
      if (setting === 'env') {
        await next.patchFile('.env', 'NEXT_TELEMETRY_DISABLED=1')
      }
      await next.start()
    })

    it('flushes on shutdown without evaluating config or spawning when disabled', async () => {
      expect(await next.render('/')).toContain('hello world')
      await next.stop('SIGTERM')

      expect(existsSync(path.join(next.testDir, 'flush-loaded-config'))).toBe(
        false
      )
      expect(existsSync(path.join(next.testDir, 'flush-worker-started'))).toBe(
        setting === 'enabled'
      )
      const events = findAllTelemetryEvents(
        next.cliOutput,
        'NEXT_CLI_SESSION_STOPPED'
      )
      expect(events).toHaveLength(setting === 'enabled' ? 1 : 0)
      const cacheDir = path.join(next.testDir, 'custom-output', 'dev', 'cache')
      expect(readdirSync(cacheDir)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^_events_/)])
      )
    })
  }
)

// Windows emulates SIGTERM by terminating the process without running its handler.
// @force-gate !windows
describe('telemetry detached-flush with a pending upload', () => {
  const { next, isTurbopack, isRspack } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: {
      CI: '1',
      NEXT_TELEMETRY_DEBUG: '',
      NEXT_TELEMETRY_DISABLED: '',
      NODE_OPTIONS: '--require ./track-worker.cjs',
    },
  })

  it('lets next dev exit before the collector responds to its session event', async () => {
    const port = await findPort()
    const controller = new AbortController()
    let upload: { body: string; response: ServerResponse } | undefined
    const collector = createServer((req, response) => {
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        upload = { body, response }
      })
    })
    collector.listen(0, '127.0.0.1')
    await once(collector, 'listening')

    try {
      const address = collector.address()
      if (!address || typeof address === 'string') {
        throw new Error('Expected the test collector to listen on a TCP port')
      }

      let stop: (() => boolean) | undefined
      let exitCode: number | null | undefined
      const exited = next.runCommand(
        [
          'dev',
          ...(isRspack ? [] : [isTurbopack ? '--turbopack' : '--webpack']),
          '--port',
          String(port),
        ],
        {
          env: {
            NEXT_TEST_TELEMETRY_COLLECTOR: `http://127.0.0.1:${address.port}`,
          },
          instance: (child) => {
            stop = () => child.kill('SIGTERM')
          },
          signal: controller.signal,
        }
      )
      await retry(async () => {
        expect(await (await fetchViaHTTP(port, '/')).text()).toContain(
          'hello world'
        )
      }, 30_000)
      expect(stop?.()).toBe(true)

      // Hold the response until the CLI has exited. `next dev` explicitly
      // exits; the unit test catches a missing unref() on natural exit.
      const sessionUpload = await retry(() => {
        if (!upload) throw new Error('Waiting for the session event upload')
        return upload
      }, 15_000)
      expect(JSON.parse(sessionUpload.body).events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ eventName: 'NEXT_CLI_SESSION_STOPPED' }),
        ])
      )
      void exited.then(({ code }) => (exitCode = code))
      await retry(() => expect(exitCode).toBe(0), 15_000)
      sessionUpload.response.writeHead(204).end()

      const cacheDir = path.join(next.testDir, 'custom-output', 'dev', 'cache')
      await retry(() => {
        expect(readdirSync(cacheDir)).not.toEqual(
          expect.arrayContaining([expect.stringMatching(/^_events_/)])
        )
      })
    } finally {
      controller.abort()
      const closed = once(collector, 'close')
      collector.close()
      collector.closeAllConnections()
      await closed
    }
  })
})
