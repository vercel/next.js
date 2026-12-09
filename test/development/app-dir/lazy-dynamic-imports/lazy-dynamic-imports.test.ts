import { promises as fs } from 'fs'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { getRedboxSource, retry, waitFor, waitForRedbox } from 'next-test-utils'
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'lazy-dynamic-imports',
  () => {
    const { next } = nextTestSetup({
      files: __dirname,
    })

    async function assetsContaining(
      marker: string,
      outputDir: 'static' | 'server' = 'static'
    ): Promise<string[]> {
      const root = path.join(next.testDir, next.distDir, outputDir)
      const matches: string[] = []

      async function walk(dir: string) {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          const entryPath = path.join(dir, entry.name)
          if (entry.isDirectory()) {
            await walk(entryPath)
          } else if (
            // The dev server may rewrite a chunk while we are walking it.
            (await fs.readFile(entryPath, 'utf8').catch(() => '')).includes(
              marker
            )
          ) {
            matches.push(entryPath)
          }
        }
      }

      await walk(root)
      return matches
    }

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

    it('activates a dynamic import over HTTP and keeps Fast Refresh working', async () => {
      const targetPath = path.join('app', 'target.tsx')
      const originalTarget = await next.readFile(targetPath)

      expect(await next.render('/server-import')).toContain(
        'server-dynamic-import'
      )
      expect(await next.render('/server-next-dynamic')).toContain(
        'server-next-dynamic'
      )
      expect(await next.fetch('/untouched').then((res) => res.status)).toBe(200)

      const browser = await next.browser('/')

      expect(await browser.elementByCss('#eager').text()).toBe(
        'eager-marker-7c2a'
      )
      expect(await browser.elementByCss('#eager-shared').text()).toBe(
        'shared-dependency-marker-b31f'
      )
      const initialChunkPaths: string[] = await browser.eval(`
        [...new Set(performance.getEntriesByType('resource')
          .map((entry) => new URL(entry.name).pathname)
          .filter((pathname) => pathname.endsWith('.js')))]
      `)
      const initialChunkContents = await Promise.all(
        initialChunkPaths.map((chunkPath) =>
          next.fetch(chunkPath).then((res) => res.text())
        )
      )
      expect(
        initialChunkContents.some((content) =>
          content.includes('shared-dependency-marker-b31f')
        )
      ).toBe(true)

      await browser.elementByCss('#load-overlap').click()
      await retry(async () => {
        expect(await browser.elementByCss('#overlap-result').text()).toBe(
          'shared-dependency-marker-b31f'
        )
      })
      const chunksAfterOverlap: string[] = await browser.eval(`
        [...new Set(performance.getEntriesByType('resource')
          .map((entry) => new URL(entry.name).pathname)
          .filter((pathname) => pathname.endsWith('.js')))]
      `)
      const overlapChunkPaths = chunksAfterOverlap.filter(
        (chunkPath) => !initialChunkPaths.includes(chunkPath)
      )
      expect(overlapChunkPaths).not.toHaveLength(0)
      const overlapChunkContents = await Promise.all(
        overlapChunkPaths.map((chunkPath) =>
          next.fetch(chunkPath).then((res) => res.text())
        )
      )
      expect(
        overlapChunkContents.some((content) =>
          content.includes('shared-dependency-marker-b31f')
        )
      ).toBe(false)

      expect(await assetsContaining('lazy-marker-9a4e')).toHaveLength(0)
      expect(await assetsContaining('color: green')).toHaveLength(0)
      expect(await assetsContaining('untouched-marker-2d8c')).toHaveLength(0)
      // A valid-looking activation path that no lazy proxy owns falls through to the static handler.
      expect(
        await next
          .fetch(
            '/_next/static/chunks/not-a-lazy-chunk-lazy-compilation-0123456789abcdef.js'
          )
          .then((res) => res.status)
      ).toBe(404)

      const initialTimeOrigin = await browser.eval('performance.timeOrigin')
      await browser.elementByCss('#load').click()
      await retry(async () => {
        expect(await browser.elementByCss('#target').text()).toBe(
          'lazy-marker-9a4e'
        )
      })
      expect(await browser.elementByCss('#lazy-shared').text()).toBe(
        'shared-dependency-marker-b31f'
      )
      const loadedChunkPaths: string[] = await browser.eval(`
        [...new Set(performance.getEntriesByType('resource')
          .map((entry) => new URL(entry.name).pathname)
          .filter((pathname) => pathname.endsWith('.js')))]
      `)
      const lazyChunkPaths = loadedChunkPaths.filter(
        (chunkPath) => !chunksAfterOverlap.includes(chunkPath)
      )
      expect(lazyChunkPaths).not.toHaveLength(0)
      const lazyChunkContents = await Promise.all(
        lazyChunkPaths.map((chunkPath) =>
          next.fetch(chunkPath).then((res) => res.text())
        )
      )
      expect(
        lazyChunkContents.some((content) =>
          content.includes('lazy-marker-9a4e')
        )
      ).toBe(true)
      expect(
        lazyChunkContents.some((content) =>
          content.includes('shared-dependency-marker-b31f')
        )
      ).toBe(false)
      expect(
        await browser.eval(
          `getComputedStyle(document.querySelector('#target')).color`
        )
      ).toBe('rgb(0, 128, 0)')
      expect(await assetsContaining('lazy-marker-9a4e')).not.toHaveLength(0)
      expect(await assetsContaining('color: green')).not.toHaveLength(0)
      expect(await assetsContaining('untouched-marker-2d8c')).toHaveLength(0)
      expect(await browser.eval('performance.timeOrigin')).toBe(
        initialTimeOrigin
      )

      await browser.elementByCss('#run-action').click()
      await retry(async () => {
        expect(await browser.elementByCss('#action-result').text()).toBe(
          'lazy-action-result'
        )
      })

      const targetAsset = (await assetsContaining('lazy-marker-9a4e')).find(
        (asset) => asset.endsWith('.js')
      )
      expect(targetAsset).toBeDefined()
      const sourceMapResponse = await next.fetch(
        `/__nextjs_source-map?filename=${encodeURIComponent(targetAsset!)}`
      )
      expect(sourceMapResponse.status).toBe(200)
      expect(await sourceMapResponse.json()).toHaveProperty('version', 3)

      const timeOrigin = await browser.eval('performance.timeOrigin')
      try {
        await next.patchFile(
          targetPath,
          originalTarget.replace('lazy-marker-9a4e', 'updated-marker')
        )
        await retry(async () => {
          expect(await browser.elementByCss('#target').text()).toBe(
            'updated-marker'
          )
        })
        expect(await browser.eval('performance.timeOrigin')).toBe(timeOrigin)
      } finally {
        await next.patchFile(targetPath, originalTarget)
      }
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

    it('does not parse a dynamic import target before activation', async () => {
      const targetPath = path.join(
        'app',
        'parse-error',
        'parse-error-target.ts'
      )
      const demoPath = path.join('app', 'parse-error', 'parse-error-demo.tsx')
      const originalTarget = await next.readFile(targetPath)
      const originalDemo = await next.readFile(demoPath)

      try {
        await next.patchFile(
          targetPath,
          `export const parseError = 'parse-error-proves-target-was-analyzed'
export const invalid = ;`
        )
        const browser = await next.browser('/parse-error')

        expect(await browser.elementByCss('#parse-error-idle').text()).toBe(
          'not parsed'
        )

        await next.patchFile(
          demoPath,
          originalDemo.replace('not parsed', 'still not parsed')
        )
        await retry(async () => {
          expect(await browser.elementByCss('#parse-error-idle').text()).toBe(
            'still not parsed'
          )
        })
        expect(
          await browser.eval(`
            Boolean(document.querySelector('nextjs-portal')?.shadowRoot
              ?.querySelector('[data-nextjs-dialog]'))
          `)
        ).toBe(false)

        const cliOutput = next.getCliOutputFromHere()
        await browser.elementByCss('#load-parse-error').click()
        await retry(async () => {
          expect(cliOutput()).toContain(
            'parse-error-proves-target-was-analyzed'
          )
        })
        const source = browser
          .locateRedbox()
          .locator('[data-nextjs-codeframe], [data-nextjs-terminal]', {
            hasText: 'parse-error-proves-target-was-analyzed',
          })
        await retry(async () => {
          expect(await source.innerText()).toContain(
            'parse-error-proves-target-was-analyzed'
          )
        })
      } finally {
        await next.patchFile(targetPath, originalTarget)
        await next.patchFile(demoPath, originalDemo)
      }
    })

    it('parses a client next/dynamic target before it is rendered', async () => {
      const targetPath = path.join('app', 'client-next-dynamic', 'target.tsx')
      const originalTarget = await next.readFile(targetPath)

      try {
        await next.patchFile(
          targetPath,
          `${originalTarget}\nexport const invalid = ;`
        )
        const browser = await next.browser('/client-next-dynamic')

        await waitForRedbox(browser)
        expect(await getRedboxSource(browser)).toContain(
          './app/client-next-dynamic/target.tsx'
        )
      } finally {
        await next.patchFile(targetPath, originalTarget)
      }
    })

    it('preloads CSS for an SSR-rendered next/dynamic component', async () => {
      const $ = await next.render$('/next-dynamic-css')
      const href = $('link[rel="stylesheet"][data-precedence="dynamic"]').attr(
        'href'
      )

      expect(href).toBeDefined()
      expect(
        await next.fetch(href!).then((response) => response.text())
      ).toContain('next-dynamic-css-marker')
    })

    it('preloads and applies CSS for a Pages next/dynamic component', async () => {
      const $ = await next.render$('/pages-next-dynamic-css')
      expect($('#pages-dynamic-target').text()).toBe(
        'pages-next-dynamic-marker'
      )

      const stylesheetHrefs = $('link[rel="stylesheet"]')
        .map((_, link) => $(link).attr('href'))
        .get()
      const stylesheets = await Promise.all(
        stylesheetHrefs.map((href) =>
          next.fetch(href).then((response) => response.text())
        )
      )
      const targetStylesheet = stylesheets.findIndex((css) =>
        css.includes('pages-dynamic-target')
      )
      expect(targetStylesheet).not.toBe(-1)
      const preloadHrefs = $('link[rel="preload"][as="style"]')
        .map((_, link) => $(link).attr('href'))
        .get()
      expect(preloadHrefs).toContain(stylesheetHrefs[targetStylesheet])

      const scriptPreloadHrefs = $('link[rel="preload"][as="script"]')
        .map((_, link) => $(link).attr('href'))
        .get()
      const preloadedScripts = await Promise.all(
        scriptPreloadHrefs.map((href) =>
          next.fetch(href).then((response) => response.text())
        )
      )
      const targetScript = preloadedScripts.findIndex((script) =>
        script.includes('pages-next-dynamic-marker')
      )
      expect(targetScript).not.toBe(-1)
      const scriptSources = $('script[src]')
        .map((_, script) => $(script).attr('src'))
        .get()
      expect(scriptSources).toContain(scriptPreloadHrefs[targetScript])

      const browser = await next.browser('/pages-next-dynamic-css')
      await retry(async () => {
        expect(await browser.elementByCss('#pages-dynamic-target').text()).toBe(
          'pages-next-dynamic-marker'
        )
        expect(
          await browser
            .elementByCss('#pages-dynamic-target')
            .getComputedCss('color')
        ).toBe('rgb(23, 45, 67)')
      })
    })

    it('activates a pattern import without colliding with its target', async () => {
      const browser = await next.browser('/pattern')
      const getActivationKeys = async (): Promise<string[]> =>
        browser.eval(`
          [...new Set(performance.getEntriesByType('resource')
            .map((entry) => entry.name.match(/lazy-compilation-([0-9a-f]{16})/)?.[1])
            .filter(Boolean))]
        `)
      const initialManifests = await getActivationKeys()

      await browser.elementByCss('#load-pattern').click()
      await retry(async () => {
        expect(await browser.elementByCss('#load-pattern').text()).toBe(
          'pattern a'
        )
      })
      const manifestsAfterA = await getActivationKeys()
      expect(
        manifestsAfterA.filter(
          (pathname) => !initialManifests.includes(pathname)
        )
      ).toHaveLength(1)

      await browser.eval(`location.hash = 'b'`)
      await browser.elementByCss('#load-pattern').click()
      await retry(async () => {
        expect(await browser.elementByCss('#load-pattern').text()).toBe(
          'pattern b'
        )
      })
      const manifestsAfterB = await getActivationKeys()
      expect(
        manifestsAfterB.filter(
          (pathname) => !manifestsAfterA.includes(pathname)
        )
      ).toHaveLength(1)
    })

    it('compiles an import.meta.glob match only when its thunk is called', async () => {
      const browser = await next.browser('/glob')
      expect(await browser.elementByCss('#load-glob').text()).toBe('idle')
      expect(await assetsContaining('glob-marker-a-5e1d')).toHaveLength(0)
      expect(await assetsContaining('glob-marker-b-8f3c')).toHaveLength(0)

      await browser.elementByCss('#load-glob').click()
      await retry(async () => {
        expect(await browser.elementByCss('#load-glob').text()).toBe(
          'glob-marker-a-5e1d'
        )
      })
      expect(await assetsContaining('glob-marker-a-5e1d')).not.toHaveLength(0)
      expect(await assetsContaining('glob-marker-b-8f3c')).toHaveLength(0)
    })

    it('shares a proxy for repeated imports', async () => {
      const browser = await next.browser('/duplicate')
      const getActivationKeys = async (): Promise<string[]> =>
        browser.eval(`
          [...new Set(performance.getEntriesByType('resource')
            .map((entry) => entry.name.match(/lazy-compilation-([0-9a-f]{16})/)?.[1])
            .filter(Boolean))]
        `)
      const initialManifests = await getActivationKeys()

      await browser.elementByCss('#load-first').click()
      await retry(async () => {
        expect(await browser.elementByCss('#load-first').text()).toBe(
          'duplicate target'
        )
      })
      expect(await browser.elementByCss('#load-second').text()).toBe(
        'second idle'
      )
      const manifestsAfterFirst = await getActivationKeys()
      expect(
        manifestsAfterFirst.filter(
          (pathname) => !initialManifests.includes(pathname)
        )
      ).toHaveLength(1)

      await browser.elementByCss('#load-second').click()
      await retry(async () => {
        expect(await browser.elementByCss('#load-second').text()).toBe(
          'duplicate target'
        )
      })
      const manifestsAfterSecond = await getActivationKeys()
      expect(
        manifestsAfterSecond.filter(
          (pathname) => !manifestsAfterFirst.includes(pathname)
        )
      ).toHaveLength(0)

      await browser.elementByCss('#load-third').click()
      await retry(async () => {
        expect(await browser.elementByCss('#load-third').text()).toBe(
          'duplicate target'
        )
      })
      const manifestsAfterThird = await getActivationKeys()
      expect(
        manifestsAfterThird.filter(
          (pathname) => !manifestsAfterSecond.includes(pathname)
        )
      ).toHaveLength(0)
    })

    it('supports different requests from one origin resolving to the same target', async () => {
      const browser = await next.browser('/proxy-identity')
      const getActivationKeys = async (): Promise<string[]> =>
        browser.eval(`
          [...new Set(performance.getEntriesByType('resource')
            .map((entry) => entry.name.match(/lazy-compilation-([0-9a-f]{16})/)?.[1])
            .filter(Boolean))]
        `)
      const initialManifests = await getActivationKeys()

      await browser.elementByCss('#load-extensionless').click()
      await retry(async () => {
        expect(await browser.elementByCss('#load-extensionless').text()).toBe(
          'proxy identity target'
        )
      })
      const manifestsAfterFirst = await getActivationKeys()
      expect(
        manifestsAfterFirst.filter(
          (pathname) => !initialManifests.includes(pathname)
        )
      ).toHaveLength(1)
      await browser.elementByCss('#load-explicit-extension').click()
      await retry(async () => {
        expect(
          await browser.elementByCss('#load-explicit-extension').text()
        ).toBe('proxy identity target')
      })
      const manifestsAfterSecond = await getActivationKeys()
      expect(
        manifestsAfterSecond.filter(
          (pathname) => !manifestsAfterFirst.includes(pathname)
        )
      ).toHaveLength(0)
    })

    it('waits for top-level await in an activated target', async () => {
      const browser = await next.browser('/top-level-await')

      expect(await browser.elementByCss('#load-top-level-await').text()).toBe(
        'top-level await idle'
      )
      await browser.elementByCss('#load-top-level-await').click()
      await retry(async () => {
        expect(await browser.elementByCss('#load-top-level-await').text()).toBe(
          'top-level await target'
        )
      })
    })

    it('supports direct dynamic CSS imports', async () => {
      const cssPath = path.join('app', 'direct.css')
      const originalCss = await next.readFile(cssPath)

      try {
        const browser = await next.browser('/direct-css')
        await browser.elementByCss('#load-direct-css').click()
        await retry(async () => {
          expect(await browser.elementByCss('#direct-css-result').text()).toBe(
            'rgb(12, 34, 56)'
          )
        })
        expect(
          await assetsContaining('direct-css-marker-f6a1')
        ).not.toHaveLength(0)

        await browser.elementByCss('#load-direct-css-module').click()
        await retry(async () => {
          expect(
            await browser.eval(
              `getComputedStyle(document.querySelector('#direct-css-module-result')).color`
            )
          ).toBe('rgb(70, 80, 90)')
        })

        const timeOrigin = await browser.eval('performance.timeOrigin')
        await next.patchFile(
          cssPath,
          originalCss.replace('rgb(12, 34, 56)', 'rgb(65, 43, 21)')
        )
        await retry(async () => {
          expect(
            await browser.eval(
              `getComputedStyle(document.querySelector('#direct-css-result')).color`
            )
          ).toBe('rgb(65, 43, 21)')
        })
        expect(await browser.eval('performance.timeOrigin')).toBe(timeOrigin)
      } finally {
        await next.patchFile(cssPath, originalCss)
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
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'Pages Router lazy dynamic imports',
  () => {
    describe.each([
      { owner: '_app', modal: 'app-modal', text: 'App modal' },
      { owner: 'the page', modal: 'page-modal', text: 'Page modal' },
    ])('owned by $owner', ({ modal, text }) => {
      const { next } = nextTestSetup({
        files: path.join(__dirname, 'pages-global'),
      })

      it('activates the import on the first click', async () => {
        const lazyRequests: string[] = []
        const browser = await next.browser('/', {
          beforePageLoad(page) {
            page.on('request', (request) => {
              const { pathname } = new URL(request.url())
              if (
                pathname.startsWith('/_next/static/chunks/') &&
                pathname.includes('lazy-compilation-')
              ) {
                lazyRequests.push(pathname)
              }
            })
          },
        })
        const timeOrigin = await browser.eval('performance.timeOrigin')
        const cliOutput = next.getCliOutputFromHere()

        expect(lazyRequests).toHaveLength(0)
        await browser.elementByCss(`#open-${modal}`).click()
        await retry(async () => {
          expect(await browser.elementByCss(`#${modal}`).text()).toBe(text)
        })
        expect(lazyRequests.length).toBeGreaterThan(0)
        expect(await browser.eval('performance.timeOrigin')).toBe(timeOrigin)
        expect(cliOutput()).not.toMatch(
          /PageNotFoundError|route not found \/_app/
        )
        expect(
          (await browser.log()).map(({ message }) => message).join('\n')
        ).not.toMatch(/Lazily compiled dynamic import.*was not activated/)
      })
    })
  }
)
