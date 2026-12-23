import * as path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { waitForNoRedbox, retry } from 'next-test-utils'

type AsyncImportTestGroup =
  | 'server'
  | 'client-and-route-handler'
  | 'outside-render'

export function registerBundledAsyncImportTests(group?: AsyncImportTestGroup) {
  const { next, isNextStart, isNextDev } = nextTestSetup({
    files: path.join(__dirname, 'bundled'),
  })

  if (!group && isNextStart) {
    it('does not cause any routes to become (partially) dynamic', async () => {
      const prerenderManifest = JSON.parse(
        await next.readFile('.next/prerender-manifest.json')
      )

      // For the purpose of this test we don't consider an incomplete shell.
      const prerenderedRoutes = Object.keys(prerenderManifest.routes)
        .sort()
        .filter((route) => {
          const filename = route.replace(/^\//, '').replace(/^$/, 'index')
          try {
            return next
              .readFileSync(`.next/server/app/${filename}.html`)
              .endsWith('</html>')
          } catch (err) {
            if ('code' in err && err.code === 'ENOENT') {
              // the route was prerendered, but we didn't find a HTML file for it.
              // this means it must be a GET route handler, not a page
              return true
            } else {
              throw err
            }
          }
        })

      expect(prerenderedRoutes).toMatchInlineSnapshot(`
       [
         "/_global-error",
         "/_not-found",
         "/inside-render/client/async-module",
         "/inside-render/client/sync-module",
         "/inside-render/route-handler/async-module",
         "/inside-render/route-handler/sync-module",
         "/inside-render/server/async-module",
         "/inside-render/server/from-node-modules/cjs/sync-module",
         "/inside-render/server/from-node-modules/esm/async-module",
         "/inside-render/server/from-node-modules/esm/sync-module",
         "/inside-render/server/sync-module",
         "/not-instrumented/middleware",
         "/outside-of-render/client/async-module",
         "/outside-of-render/client/sync-module",
         "/outside-of-render/server/async-module",
         "/outside-of-render/server/sync-module",
       ]
      `)
    })
  }

  const testPage = async (href: string) => {
    const browser = await next.browser(href)
    // A dev reload can replace the document while the first body read is pending.
    await retry(async () => {
      expect(await browser.elementByCss('body').text()).toBe('hello')
    })
    if (isNextDev) {
      await retry(async () => {
        // we shouldn't get any errors from `spawnDynamicValidationInDev`
        await waitForNoRedbox(browser)
      })
    }
  }

  if (!group || group === 'server') {
    describe('inside a server component', () => {
      it('import of a sync module', async () => {
        await testPage('/inside-render/server/sync-module')
      })

      it('import of module with top-level-await', async () => {
        await testPage('/inside-render/server/async-module')
      })

      describe('dynamic import in node_modules', () => {
        describe('in an ESM package', () => {
          it('import of a sync module', async () => {
            await testPage(
              '/inside-render/server/from-node-modules/esm/sync-module'
            )
          })

          it('import of module with top-level-await', async () => {
            await testPage(
              '/inside-render/server/from-node-modules/esm/async-module'
            )
          })
        })

        describe('in a CJS package', () => {
          // CJS can't do top-level-await, so we're only testing sync modules
          it('import of a sync module', async () => {
            await testPage(
              '/inside-render/server/from-node-modules/cjs/sync-module'
            )
          })
        })
      })
    })
  }

  if (!group || group === 'client-and-route-handler') {
    describe('inside a client component', () => {
      it('import of a sync module', async () => {
        await testPage('/inside-render/client/sync-module')
      })

      it('import of module with top-level-await', async () => {
        await testPage('/inside-render/client/async-module')
      })
    })

    describe('inside a GET route handler', () => {
      it('import of a sync module', async () => {
        const result = await next
          .fetch('/inside-render/route-handler/sync-module')
          .then((res) => res.text())
        expect(result).toBe('hello')
      })

      it('import of module with top-level-await', async () => {
        const result = await next
          .fetch('/inside-render/route-handler/async-module')
          .then((res) => res.text())
        expect(result).toBe('hello')
      })
    })
  }

  if (!group || group === 'outside-render') {
    describe('outside of render', () => {
      describe('server', () => {
        it('import of a sync module', async () => {
          await testPage('/outside-of-render/server/sync-module')
        })

        it('import of module with top-level-await', async () => {
          await testPage('/outside-of-render/server/async-module')
        })
      })

      describe('client', () => {
        it('import of a sync module', async () => {
          await testPage('/outside-of-render/client/sync-module')
        })

        it('import of module with top-level-await', async () => {
          await testPage('/outside-of-render/client/async-module')
        })
      })
    })

    describe('are not instrumented in edge', () => {
      it('middleware', async () => {
        // indirectly tests the behavior of middleware by rendering a page which the middleware matches
        await testPage('/not-instrumented/middleware')
      })
    })
  }
}
