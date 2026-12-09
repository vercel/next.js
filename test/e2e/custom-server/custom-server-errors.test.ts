/* eslint-disable jest/no-standalone-expect -- The mode-dependent registrations still run as Jest tests. */
import { nextTestSetup, isNextDev } from 'e2e-utils'
import { fetchViaRawHttp, renderViaRawHTTP, retry } from 'next-test-utils'
import {
  describeCustomServer,
  sharedDeps,
  sharedNodeEnv,
} from '../custom-server-test-utils'

describeCustomServer(({ useHttps, tlsOpts }) => {
  // These tests start a custom Next.js server (server.js),
  // which is not supported in deploy mode.
  // @force-gate !deploy
  describe('Error when rendering without starting slash', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      startCommand: 'node server.js',
      serverReadyPattern: /- Local:/,
      env: { USE_HTTPS: useHttps, NODE_ENV: sharedNodeEnv },
      dependencies: sharedDeps,
      disableAutoSkewProtection: true,
    })
    ;(isNextDev ? it : it.skip)('should warn in development mode', async () => {
      const cliOutputBefore = next.cliOutput.length
      const html = await renderViaRawHTTP(next.url, '/no-slash', tlsOpts)
      expect(html).toContain('made it to dashboard')
      await retry(async () => {
        expect(next.cliOutput.slice(cliOutputBefore)).toContain(
          'Cannot render page with path "dashboard"'
        )
      })
    })
    ;(isNextDev ? it.skip : it)('should warn in production mode', async () => {
      const cliOutputBefore = next.cliOutput.length
      const html = await renderViaRawHTTP(next.url, '/no-slash', tlsOpts)
      expect(html).toContain('made it to dashboard')
      await retry(async () => {
        expect(next.cliOutput.slice(cliOutputBefore)).toContain(
          'Cannot render page with path "dashboard"'
        )
      })
    })
  })

  // These tests start a custom Next.js server (server.js),
  // which is not supported in deploy mode.
  // @force-gate !deploy
  describe('unhandled rejection', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      startCommand: 'node server.js',
      serverReadyPattern: /- Local:/,
      env: { USE_HTTPS: useHttps, NODE_ENV: sharedNodeEnv },
      dependencies: sharedDeps,
      disableAutoSkewProtection: true,
    })

    it('stderr should include error message and stack trace', async () => {
      const cliOutputBefore = next.cliOutput.length
      await fetchViaRawHttp(next.url, '/unhandled-rejection', tlsOpts)
      await retry(async () => {
        const newOutput = next.cliOutput.slice(cliOutputBefore)
        expect(newOutput).toContain('unhandledRejection')
      })
      const newOutput = next.cliOutput.slice(cliOutputBefore)
      expect(newOutput).toContain(
        'unhandledRejection: Error: unhandled rejection'
      )
      expect(newOutput).toMatch(/server\.js:\d+:\d+/)
    })
  })
})
