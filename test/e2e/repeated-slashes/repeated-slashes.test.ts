import path from 'path'
import { stopApp, startStaticServer } from 'next-test-utils'
import { nextTestSetup, isNextDev } from 'e2e-utils'
import { runTests } from './repeated-slashes.util'

describe('404 handling', () => {
  describe('custom _error', () => {
    // TODO(deploy-test-completion): Re-enable this suite in deploy mode.
    // It likely mutates files in the isolated local fixture after setup.
    // @force-gate !deploy
    describe('server mode', () => {
      const { next } = nextTestSetup({
        files: path.join(__dirname, 'app'),
      })

      runTests({ next, isDev: isNextDev, isPages404: false })
    })
    // @force-gate start
    describe('export mode', () => {
      const { next } = nextTestSetup({
        files: path.join(__dirname, 'app'),
        skipStart: true,
      })

      let staticServer: any
      let staticPort: number

      beforeAll(async () => {
        if (isNextDev) return

        await next.patchFile(
          'next.config.js',
          `module.exports = { output: 'export' }`
        )
        await next.build()
        staticServer = await startStaticServer(
          path.join(next.testDir, 'out'),
          path.join(next.testDir, 'out/404.html')
        )
        staticPort = staticServer.address().port
      })
      afterAll(async () => {
        if (staticServer) await stopApp(staticServer)
      })

      if (isNextDev) {
        it('no-op in dev', () => {})
        return
      }

      runTests({
        next,
        isExport: true,
        isPages404: false,
        getPort: () => staticPort,
      })
    })
  })
})
