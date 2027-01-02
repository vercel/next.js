import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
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
      })

      it('shows the import trace of an issue in a module only the service worker imports', async () => {
        await next.fetch('/')

        await retry(async () => {
          expect(next.cliOutput).toContain(
            "Module not found: Can't resolve 'service-worker-only-missing-package'"
          )
          expect(next.cliOutput).toMatch(SERVICE_WORKER_TRACE)
        })
      })
    })
  }
)
