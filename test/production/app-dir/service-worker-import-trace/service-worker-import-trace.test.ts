import { nextTestSetup } from 'e2e-utils'
import path from 'path'

// The import chain from the service worker entry to the module with the issue.
const SERVICE_WORKER_TRACE =
  /Import trace:\s+Service Worker:\s+\.\/lib\/sw-helper\.js\s+\.\/lib\/sw\.js/

// Compiling `navigator.serviceWorker.register(new URL(...))` is a
// Turbopack-only feature.
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'service-worker-import-trace',
  () => {
    describe.each(['app', 'pages'])('%s router', (router) => {
      const { next } = nextTestSetup({
        files: path.join(__dirname, 'fixtures', router),
        skipStart: true,
      })

      it('fails the build with the import trace of an issue in a module only the service worker imports', async () => {
        const { exitCode, cliOutput } = await next.build()

        expect(exitCode).not.toBe(0)
        expect(cliOutput).toContain(
          "Module not found: Can't resolve 'service-worker-only-missing-package'"
        )
        expect(cliOutput).toMatch(SERVICE_WORKER_TRACE)
      })
    })
  }
)
