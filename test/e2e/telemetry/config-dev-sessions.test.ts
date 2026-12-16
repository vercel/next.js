import type { ChildProcess } from 'child_process'
import fs from 'fs-extra'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import {
  findAllTelemetryEvents,
  findPort,
  killApp,
  retry,
} from 'next-test-utils'

describe('config telemetry', () => {
  // These tests invoke local builds to inspect their telemetry output.
  // @force-gate start
  describe('production mode', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: __dirname,
      skipStart: true,
    })

    async function launchDevServer(
      port: number,
      opts: {
        env?: Record<string, string>
        onStderr?: (msg: string) => void
        onStdout?: (msg: string) => void
      } = {}
    ): Promise<{ child: ChildProcess; exit: Promise<any> }> {
      let child!: ChildProcess
      let ready = false
      let resolveReady!: () => void
      const readyPromise = new Promise<void>((r) => {
        resolveReady = () => {
          if (!ready) {
            ready = true
            r()
          }
        }
      })

      const readyPattern = /- Local:|✓ Ready/i
      const exit = next
        .runCommand(['dev', next.testDir, '-p', String(port)], {
          env: opts.env,
          onStdout(msg) {
            opts.onStdout?.(msg)
            if (readyPattern.test(msg)) resolveReady()
          },
          onStderr(msg) {
            opts.onStderr?.(msg)
            if (readyPattern.test(msg)) resolveReady()
          },
          instance: (p) => {
            child = p
          },
        })
        .finally(() => {
          resolveReady()
        })

      await readyPromise
      return { child, exit }
    }

    it('detects i18n and image configs for session start', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.i18n-images'),
        path.join(next.testDir, 'next.config.js')
      )

      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.i18n-images')
      )

      try {
        const event1 = /NEXT_CLI_SESSION_STARTED[\s\S]+?{([\s\S]+?)}/
          .exec(cliOutput)
          .pop()

        expect(event1).toMatch(/"i18nEnabled": true/)
        expect(event1).toMatch(/"locales": "en,nl,fr"/)
        expect(event1).toMatch(/"localeDomainsCount": 2/)
        expect(event1).toMatch(/"localeDetectionEnabled": true/)
        expect(event1).toMatch(/"imageEnabled": true/)
        expect(event1).toMatch(/"imageFutureEnabled": true/)
        expect(event1).toMatch(/"imageDomainsCount": 2/)
        expect(event1).toMatch(/"imageRemotePatternsCount": 1/)
        expect(event1).toMatch(/"imageLocalPatternsCount": 3/)
        expect(event1).toMatch(/"imageSizes": "64,128,256,512,1024"/)
        expect(event1).toMatch(/"imageQualities": "25,50,75"/)
        expect(event1).toMatch(/"imageFormats": "image\/avif,image\/webp"/)
        expect(event1).toMatch(/"nextConfigOutput": null/)
        expect(event1).toMatch(/"trailingSlashEnabled": false/)
        expect(event1).toMatch(/"reactStrictMode": false/)
        if (isTurbopack) {
          expect(event1).toMatch(/"turboFlag": true/)
        } else {
          expect(event1).toMatch(/"turboFlag": false/)
        }
        expect(event1).toMatch(/"pagesDir": true/)
        expect(event1).toMatch(/"appDir": true/)
      } catch (err) {
        require('console').error('failing cliOutput', cliOutput, err)
        throw err
      }

      await fs.rename(
        path.join(next.testDir, 'next.config.i18n-images'),
        path.join(next.testDir, 'next.config.js')
      )

      let stderr2 = ''

      const { child, exit } = await launchDevServer(await findPort(), {
        onStderr(msg) {
          stderr2 += msg || ''
        },
        env: {
          NEXT_TELEMETRY_DEBUG: '1',
        },
      })
      await retry(async () => {
        expect(stderr2).toMatch(/NEXT_CLI_SESSION_STARTED/)
      })
      await killApp(child)
      await exit.catch(() => {})

      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.i18n-images')
      )

      try {
        const event2 = /NEXT_CLI_SESSION_STARTED[\s\S]+?{([\s\S]+?)}/
          .exec(stderr2)
          .pop()
        expect(event2).toMatch(/"i18nEnabled": true/)
        expect(event2).toMatch(/"locales": "en,nl,fr"/)
        expect(event2).toMatch(/"localeDomainsCount": 2/)
        expect(event2).toMatch(/"localeDetectionEnabled": true/)
        expect(event2).toMatch(/"imageDomainsCount": 2/)
        expect(event2).toMatch(/"imageRemotePatternsCount": 1/)
        expect(event2).toMatch(/"imageLocalPatternsCount": 3/)
        expect(event2).toMatch(/"imageQualities": "25,50,75"/)
        expect(event2).toMatch(/"imageSizes": "64,128,256,512,1024"/)
        expect(event2).toMatch(/"nextConfigOutput": null/)
        expect(event2).toMatch(/"trailingSlashEnabled": false/)
        expect(event2).toMatch(/"reactStrictMode": false/)
      } catch (err) {
        require('console').error(stderr2)
        throw err
      }
    })

    it('emits telemetry for filesystem cache in dev mode', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.filesystem-cache'),
        path.join(next.testDir, 'next.config.js')
      )

      let child: ChildProcess | undefined
      let exitPromise: Promise<any> | undefined
      let stderr = ''

      try {
        const result = await launchDevServer(await findPort(), {
          env: { NEXT_TELEMETRY_DEBUG: '1' },
          onStderr(msg) {
            stderr += msg || ''
          },
        })
        child = result.child
        exitPromise = result.exit

        await retry(async () => {
          const featureUsageEvents = findAllTelemetryEvents(
            stderr,
            'NEXT_BUILD_FEATURE_USAGE'
          )
          expect(featureUsageEvents).toContainEqual({
            featureName: 'turbopackFileSystemCache',
            invocationCount: 1,
          })
        })
      } catch (err) {
        require('console').error('failing stderr', err)
        throw err
      } finally {
        if (child) {
          await killApp(child)
        }
        if (exitPromise) {
          await exitPromise.catch(() => {})
        }
        await fs.rename(
          path.join(next.testDir, 'next.config.js'),
          path.join(next.testDir, 'next.config.filesystem-cache')
        )
      }
    })

    it('emits telemetry for `experimental/goRoutes` in dev mode', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.go-routes'),
        path.join(next.testDir, 'next.config.js')
      )

      let child: ChildProcess | undefined
      let exitPromise: Promise<any> | undefined
      let stderr = ''

      try {
        const result = await launchDevServer(await findPort(), {
          env: { NEXT_TELEMETRY_DEBUG: '1' },
          onStderr(msg) {
            stderr += msg || ''
          },
        })
        child = result.child
        exitPromise = result.exit

        await retry(async () => {
          const featureUsageEvents = findAllTelemetryEvents(
            stderr,
            'NEXT_BUILD_FEATURE_USAGE'
          )
          expect(featureUsageEvents).toContainEqual({
            featureName: 'experimental/goRoutes',
            invocationCount: 1,
          })
        })
      } finally {
        if (child) {
          await killApp(child)
        }
        if (exitPromise) {
          await exitPromise.catch(() => {})
        }
        await fs.rename(
          path.join(next.testDir, 'next.config.js'),
          path.join(next.testDir, 'next.config.go-routes')
        )
      }
    })
  })
})
