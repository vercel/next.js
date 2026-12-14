import path from 'path'
import { stopApp, startStaticServer } from 'next-test-utils'
import { nextTestSetup, isNextDev } from 'e2e-utils'
import { runTests } from './repeated-slashes.util'

describe('404 handling', () => {
  describe('pages/404', () => {
    // TODO(deploy-test-completion): Re-enable this suite in deploy mode.
    // It likely mutates files in the isolated local fixture after setup.
    // @force-gate !deploy
    describe('server mode', () => {
      const { next } = nextTestSetup({
        files: path.join(__dirname, 'app'),
        skipStart: true,
      })

      beforeAll(async () => {
        await next.deleteFile('pages/_error.js')
        await next.patchFile(
          'pages/404.js',
          `
          if (typeof window !== 'undefined') {
            window.errorLoad = true
          }
          export default function Page() {
            return <p id='error'>custom 404</p>
          }
        `
        )

        if (!isNextDev) {
          await next.build()
        }
        await next.start()
      })

      runTests({ next, isDev: isNextDev, isPages404: true })
    })
    // @force-gate start
    describe('pages/404 export mode', () => {
      const { next } = nextTestSetup({
        files: path.join(__dirname, 'app'),
        skipStart: true,
      })

      let staticServer: any
      let staticPort: number

      beforeAll(async () => {
        if (isNextDev) return

        await next.deleteFile('pages/_error.js')
        await next.patchFile(
          'pages/404.js',
          `
            if (typeof window !== 'undefined') {
              window.errorLoad = true
            }
            export default function Page() {
              return <p id='error'>custom 404</p>
            }
          `
        )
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
        isPages404: true,
        getPort: () => staticPort,
      })
    })
  })
})
