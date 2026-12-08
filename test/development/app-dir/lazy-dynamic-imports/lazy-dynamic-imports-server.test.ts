import path from 'path'
import { getRedboxSource, retry, waitFor, waitForRedbox } from 'next-test-utils'
import { setupLazyDynamicImportsTests } from './lazy-dynamic-imports.util'
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'lazy-dynamic-imports',
  () => {
    const { next, assetsContaining } = setupLazyDynamicImportsTests()

    it('loads instrumentation dynamic imports during startup', async () => {
      expect(
        await next.fetch('/api/lazy-import').then((res) => res.status)
      ).toBe(200)
      await retry(async () => {
        expect(next.cliOutput).toContain(
          'instrumentation-startup-target-marker'
        )
      })
    })

    it.each([
      {
        name: 'route handler',
        entryPath: 'app/api/lazy-import/route.ts',
        targetPath: 'app/api/lazy-import/target.ts',
        route: '/api/lazy-import',
        marker: 'route-lazy-target-marker',
      },
      {
        name: 'Pages API',
        entryPath: 'pages/api/lazy-import-pages.ts',
        targetPath: 'lib/lazy-pages-api-target.ts',
        route: '/api/lazy-import-pages',
        marker: 'pages-api-lazy-target-marker',
      },
    ])(
      'compiles $name imports when reached',
      async ({ entryPath, targetPath, route, marker }) => {
        await next.patchFile(
          targetPath,
          (content) => `${content}\nexport const invalid = ;`,
          async () => {
            expect(await next.fetch(route).then((res) => res.json())).toEqual({
              value: 'idle',
            })
            expect(await assetsContaining(marker, 'server')).toHaveLength(0)
          }
        )

        // Rebuild the owning entry after restoration without activating the import.
        await next.patchFile(
          entryPath,
          (content) => content.replace("'idle'", "'ready'"),
          async () => {
            await retry(async () => {
              expect(await next.fetch(route).then((res) => res.json())).toEqual(
                {
                  value: 'ready',
                }
              )
            })
            expect(await assetsContaining(marker, 'server')).toHaveLength(0)

            const responses = await Promise.all([
              next.fetch(`${route}?load=1`).then((res) => res.json()),
              next.fetch(`${route}?load=1`).then((res) => res.json()),
            ])
            expect(responses).toEqual([{ value: marker }, { value: marker }])
          }
        )

        await next.patchFile(
          targetPath,
          (content) => content.replace(marker, `updated-${marker}`),
          async () => {
            await retry(async () => {
              expect(
                await next.fetch(`${route}?load=1`).then((res) => res.json())
              ).toEqual({ value: `updated-${marker}` })
            }, 10000)
          }
        )
      }
    )

    it('compiles Pages SSR imports when reached', async () => {
      const targetPath = path.join('lib', 'lazy-pages-ssr-target.ts')
      await next.patchFile(
        targetPath,
        (content) => `${content}\nexport const invalid = ;`,
        async () => {
          expect(await next.render('/lazy-ssr')).toContain('idle')
          expect(
            await assetsContaining('pages-ssr-lazy-target-marker', 'server')
          ).toHaveLength(0)
        }
      )

      await next.patchFile(
        'pages/lazy-ssr.tsx',
        (content) => content.replace("'idle'", "'ready'"),
        async () => {
          await retry(async () => {
            const $ = await next.render$('/lazy-ssr')
            expect($('#pages-ssr-lazy-value').text()).toBe('ready')
          })
          expect(
            await assetsContaining('pages-ssr-lazy-target-marker', 'server')
          ).toHaveLength(0)

          const renders = await Promise.all([
            next.render('/lazy-ssr?load=1'),
            next.render('/lazy-ssr?load=1'),
          ])
          for (const html of renders) {
            expect(html).toContain('pages-ssr-lazy-target-marker')
          }
        }
      )

      await next.patchFile(
        targetPath,
        (content) =>
          content.replace(
            'pages-ssr-lazy-target-marker',
            'updated-pages-ssr-lazy-target-marker'
          ),
        async () => {
          await retry(async () => {
            expect(await next.render('/lazy-ssr?load=1')).toContain(
              'updated-pages-ssr-lazy-target-marker'
            )
          }, 10000)
        }
      )
    })

    it('keeps proxy imports eager', async () => {
      expect(
        await next.fetch('/lazy-proxy-probe').then((res) => res.json())
      ).toEqual({ value: 'idle' })
      expect(
        await assetsContaining('proxy-lazy-target-marker', 'server')
      ).not.toHaveLength(0)
      expect(
        await next.fetch('/lazy-proxy-probe?load=1').then((res) => res.json())
      ).toEqual({ value: 'proxy-lazy-target-marker' })
    })

    it('does not reload a page whose render activates a dynamic import, and refreshes it after editing the target', async () => {
      const valuePath = path.join('app', 'server-import-reload', 'value.ts')
      // Documents and RSC requests for the page. A reload, or a refresh for the activation that
      // the page's own render caused, would request it again.
      const pageRequests: string[] = []
      let documentRequests = 0
      const browser = await next.browser('/server-import-reload', {
        beforePageLoad(page) {
          page.on('request', (request) => {
            if (new URL(request.url()).pathname === '/server-import-reload') {
              pageRequests.push(request.url())
              if (request.resourceType() === 'document') {
                documentRequests++
              }
            }
          })
        },
      })
      expect(await browser.elementByCss('#server-import-reload').text()).toBe(
        'server-import-reload-marker'
      )
      await retry(async () => {
        expect(
          (await browser.log()).some(({ message }) =>
            message.includes('[HMR] connected')
          )
        ).toBe(true)
      })
      // A reload or refresh follows the HMR subscription and the end of the activation's update.
      await waitFor(1000)
      expect(pageRequests).toHaveLength(1)

      await next.patchFile(
        valuePath,
        (content) => content.replace('reload-marker', 'reload-updated'),
        async () => {
          await retry(async () => {
            expect(
              await browser.elementByCss('#server-import-reload').text()
            ).toBe('server-import-reload-updated')
          })
          // Only the edit's refetch, so a refresh for the activation that came after the wait
          // above is caught too.
          expect(pageRequests).toHaveLength(2)
        }
      )
      expect(documentRequests).toBe(1)
    })

    it('reports a compile error in an activated dynamic import without refreshing the page', async () => {
      const valuePath = path.join('app', 'server-import-error', 'value.ts')
      const pageRequests: string[] = []
      let documentRequests = 0
      const browser = await next.browser('/server-import-error', {
        beforePageLoad(page) {
          page.on('request', (request) => {
            if (new URL(request.url()).pathname === '/server-import-error') {
              pageRequests.push(request.url())
              if (request.resourceType() === 'document') {
                documentRequests++
              }
            }
          })
        },
      })
      expect(await browser.elementByCss('#server-import-error').text()).toBe(
        'server-import-error-marker'
      )
      await retry(async () => {
        expect(
          (await browser.log()).some(({ message }) =>
            message.includes('[HMR] connected')
          )
        ).toBe(true)
      })
      await waitFor(1000)
      expect(pageRequests).toHaveLength(1)

      const originalValue = await next.readFile(valuePath)
      try {
        await next.patchFile(
          valuePath,
          `export { value } from './missing-module'\n`
        )
        await waitForRedbox(browser)
        expect(await getRedboxSource(browser)).toContain(
          './app/server-import-error/value.ts'
        )
        // A refresh would refetch the page into the broken module.
        await waitFor(1000)
        expect(pageRequests).toHaveLength(1)

        await next.patchFile(
          valuePath,
          `export const value = 'server-import-error-fixed'\n`
        )
        await retry(async () => {
          expect(
            await browser.elementByCss('#server-import-error').text()
          ).toBe('server-import-error-fixed')
        })
        // Only the fix's refetch, so a refresh into the broken module that came after the wait
        // above is caught too.
        expect(pageRequests).toHaveLength(2)
        expect(documentRequests).toBe(1)
      } finally {
        await next.patchFile(valuePath, originalValue)
      }
    })

    it('updates a Pages page after editing a target that only getServerSideProps imports', async () => {
      const targetPath = path.join('lib', 'lazy-gssp-reload-target.ts')
      let loads = 0
      const browser = await next.browser('/lazy-gssp-reload', {
        beforePageLoad(page) {
          page.on('load', () => {
            loads++
          })
        },
      })
      expect(await browser.elementByCss('#lazy-gssp-reload').text()).toBe(
        'lazy-gssp-reload-marker'
      )

      await next.patchFile(
        targetPath,
        (content) => content.replace('reload-marker', 'reload-updated'),
        async () => {
          await retry(async () => {
            expect(await browser.elementByCss('#lazy-gssp-reload').text()).toBe(
              'lazy-gssp-reload-updated'
            )
          })
        }
      )
      expect(loads).toBe(1)
    })

    it('refreshes a page after editing the target of a nested lazy import', async () => {
      const browser = await next.browser('/nested-server-edit')
      expect(await browser.elementByCss('#nested-server-edit').text()).toBe(
        'nested-inner-marker'
      )
      await next.patchFile(
        path.join('app', 'nested-server-edit', 'inner.ts'),
        (content) => content.replace('inner-marker', 'inner-updated'),
        async () => {
          await retry(async () => {
            expect(
              await browser.elementByCss('#nested-server-edit').text()
            ).toBe('nested-inner-updated')
          })
        }
      )
    })

    it('does not compile a server component dynamic import before it is reached', async () => {
      const targetPath = path.join(
        'app',
        'server-graph',
        'lazy-server-content.tsx'
      )
      const originalTarget = await next.readFile(targetPath)

      try {
        await next.patchFile(
          targetPath,
          `${originalTarget}\nexport const invalid = ;`
        )
        expect(await next.render('/server-graph')).toContain(
          'reveal server graph'
        )
        expect(
          await assetsContaining('server-graph-marker', 'server')
        ).toHaveLength(0)
      } finally {
        await next.patchFile(targetPath, originalTarget)
      }
      const renders = await Promise.all([
        next.render('/server-graph?show=1'),
        next.render('/server-graph?show=1'),
      ])
      for (const html of renders) {
        expect(html).toContain('server-graph-marker')
        expect(html).toContain('hydrate-client')
        expect(html).not.toContain('Could not find the module')
      }
    })

    it('preserves client and server references behind a lazy server component import', async () => {
      const browser = await next.browser('/server-graph')

      expect(
        await browser.hasElementByCssSelector('#server-graph-marker')
      ).toBe(false)
      await browser.elementByCss('#reveal-server-graph').click()
      await retry(async () => {
        expect(await browser.elementByCss('#server-graph-marker').text()).toBe(
          'server-graph-marker'
        )
      })

      await browser.elementByCss('#hydrate-client').click()
      await retry(async () => {
        expect(await browser.elementByCss('#hydration-result').text()).toBe(
          'hydrated'
        )
      })

      await browser.elementByCss('#run-hidden-action').click()
      await retry(async () => {
        expect(await browser.elementByCss('#hidden-action-result').text()).toBe(
          'hidden-action-result'
        )
      })

      const targetPath = path.join(
        'app',
        'server-graph',
        'lazy-server-content.tsx'
      )
      const originalTarget = await next.readFile(targetPath)
      try {
        await next.patchFile(
          targetPath,
          originalTarget.replace(
            'server-graph-marker',
            'updated-server-graph-marker'
          )
        )
        await retry(async () => {
          expect(await next.render('/server-graph?show=1')).toContain(
            'updated-server-graph-marker'
          )
        }, 10000)
      } finally {
        await next.patchFile(targetPath, originalTarget)
      }
    })

    it('activates dynamic imports reached during server rendering', async () => {
      const hostPath = path.join('app', 'ssr-dynamic', 'host.tsx')
      const targetPath = path.join('app', 'ssr-dynamic', 'ssr-target.tsx')
      const originalHost = await next.readFile(hostPath)
      const originalTarget = await next.readFile(targetPath)

      try {
        await next.patchFile(
          targetPath,
          `${originalTarget}\nexport const invalid = ;`
        )
        expect(await next.render('/ssr-dynamic')).toContain(
          'SSR target not rendered'
        )
        expect(
          await assetsContaining('ssr-lazy-marker-4f31', 'server')
        ).toHaveLength(0)
      } finally {
        await next.patchFile(targetPath, originalTarget)
      }

      await retry(async () => {
        expect(await next.render('/ssr-dynamic?target=ssr')).toContain(
          'ssr-lazy-marker-4f31'
        )
      })
      expect(
        await assetsContaining('ssr-lazy-marker-4f31', 'server')
      ).not.toHaveLength(0)
      expect(await assetsContaining('ssr-lazy-marker-4f31')).toHaveLength(0)

      try {
        await next.patchFile(
          hostPath,
          originalHost.replace('<SsrTarget />', '<SsrTarget key="edited" />')
        )
        await retry(async () => {
          expect(await next.render('/ssr-dynamic?target=ssr')).toContain(
            'ssr-lazy-marker-4f31'
          )
        })
      } finally {
        await next.patchFile(hostPath, originalHost)
      }

      const renders = await Promise.all([
        next.render('/ssr-dynamic?target=concurrent'),
        next.render('/ssr-dynamic?target=concurrent'),
      ])
      for (const html of renders) {
        expect(html).toContain('concurrent-lazy-marker-6c20')
      }
    })
  }
)
