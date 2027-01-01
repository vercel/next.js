import { join } from 'path'
import type { Server } from 'http'
import type { Page as PlaywrightPage } from 'playwright'
import stripAnsi from 'strip-ansi'
import { nextTestSetup } from 'e2e-utils'
import { findPort, retry, startStaticServer } from 'next-test-utils'

const webpack = require('next/dist/compiled/webpack/webpack')
  .webpack as typeof import('webpack')

async function buildRemote(
  context: string,
  outputPath: string,
  remoteOrigin: string,
  worker = false
) {
  await new Promise<void>((resolve, reject) => {
    webpack(
      {
        mode: 'development',
        context,
        target: worker ? 'webworker' : 'web',
        entry: {},
        output: {
          path: outputPath,
          publicPath: `${remoteOrigin}/${worker ? 'worker' : 'browser'}/`,
          uniqueName: worker ? 'webpack-worker-catalog' : 'webpack-catalog',
          chunkLoading: worker ? 'import-scripts' : 'jsonp',
          globalObject: 'globalThis',
        },
        plugins: [
          ...(worker
            ? []
            : [
                new webpack.BannerPlugin({
                  raw: true,
                  footer: true,
                  include: /^remoteEntry$/,
                  banner: `;(() => {
                    const container = globalThis.catalog;
                    globalThis.catalog = {
                      ...container,
                      async get(request, ...args) {
                        const factory = await container.get(request, ...args);
                        if (request !== './live') return factory;
                        return (...factoryArgs) => {
                          globalThis.__mfFixtureLiveFactoryCalls =
                            (globalThis.__mfFixtureLiveFactoryCalls ?? 0) + 1;
                          return factory(...factoryArgs);
                        };
                      },
                    };
                  })();`,
                }),
              ]),
          new webpack.container.ModuleFederationPlugin({
            name: worker ? 'workerCatalog' : 'catalog',
            filename: worker ? 'remoteEntry.mjs' : 'remoteEntry',
            exposes: {
              './component': './component.js',
              './message': './message.js',
              './alias-message': './alias-message.js',
              './callable': './callable.cjs',
              './object': './object.cjs',
              './live': './live.js',
              './shared-commonjs': './shared-commonjs.cjs',
              './versions': './versions.js',
            },
            shared: {
              'alias-share': {
                import: false,
                strictVersion: true,
                requiredVersion: '^2.0.0',
              },
              'relative-share': { import: false, requiredVersion: '1.0.0' },
              // This fixture tests the host's React instance, not the remote's fallback.
              react: { singleton: true, import: false, requiredVersion: false },
              ...Object.fromEntries(
                [
                  'federation-shared-class',
                  'federation-shared-marked',
                  'federation-shared-esm',
                ].map(
                  (name) =>
                    [
                      name,
                      {
                        import: false,
                        strictVersion: true,
                        requiredVersion: '1.0.0',
                      },
                    ] as const
                )
              ),
              ...(worker
                ? {}
                : {
                    'shared-value': {
                      import: false,
                      singleton: true,
                      strictVersion: true,
                      requiredVersion: '^1.0.0',
                    },
                    'remote-shared': {
                      singleton: true,
                      version: '2.1.0',
                    },
                  }),
            },
          }),
        ],
      },
      (error, stats) => {
        if (error) return reject(error)
        if (stats?.hasErrors()) {
          return reject(new Error(stats.toString({ errors: true })))
        }
        resolve()
      }
    )
  })
}

const NON_RANGE_DEPENDENCY = 'https://example.invalid/federation-build-only.tgz'

// @force-gate turbopack
describe('turbopack module federation with a webpack remote', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    // The separately launched webpack server is not reachable from a deployed fixture.
    skipDeployment: true,
  })
  if (skipped) return

  let remoteServer: Server | undefined
  let remoteOrigin: string
  let remoteContext: string
  let remoteOutput: string

  beforeAll(async () => {
    const remotePort = await findPort()
    remoteOrigin = `http://localhost:${remotePort}`
    remoteOutput = join(next.testDir, 'remote-dist')
    remoteContext = join(next.testDir, 'remote')
    await buildRemote(
      remoteContext,
      join(remoteOutput, 'browser'),
      remoteOrigin
    )
    await buildRemote(
      remoteContext,
      join(remoteOutput, 'worker'),
      remoteOrigin,
      true
    )
    remoteServer = await startStaticServer(remoteOutput, undefined, remotePort)
    process.env.MF_REMOTE_ORIGIN = remoteOrigin
    process.env.NEXT_PUBLIC_MF_REMOTE_ORIGIN = remoteOrigin
    // The package is installed by the fixture, not fetched from this specifier.
    await next.patchFile('package.json', (source) => {
      if (!source) throw new Error('Missing fixture package.json')
      const manifest = JSON.parse(source)
      manifest.dependencies = {
        ...manifest.dependencies,
        'default-shared': NON_RANGE_DEPENDENCY,
      }
      return JSON.stringify(manifest)
    })
    await writeSharedProvider(next)
    await next.start()
  })

  afterAll(async () => {
    delete process.env.MF_REMOTE_ORIGIN
    delete process.env.NEXT_PUBLIC_MF_REMOTE_ORIGIN
    const server = remoteServer
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        // Browser connections can remain open until the Next.js fixture is destroyed.
        server.closeAllConnections()
      })
    }
  })

  it('loads a module exposed by webpack', async () => {
    const browser = await next.browser('/')
    // Hydration can finish before dev has compiled the remote's lazy providers.
    await retry(async () => {
      expect(await browser.elementByCss('#remote-message').text()).toBe(
        'hello from Turbopack host sharing'
      )
    }, 30_000)
    await retry(async () => {
      expect(await browser.elementByCss('#remote-react-component').text()).toBe(
        'next/dynamic from webpack remote'
      )
      expect(await browser.elementByCss('#federated-wrapper').text()).toBe(
        'hello from Turbopack host sharing'
      )
      expect(await browser.elementByCss('#aliased-provider').text()).toBe(
        '2.x provider chosen by the client resolver | Turbopack host sharing'
      )
      expect(await browser.elementByCss('#host-shared-message').text()).toBe(
        'Turbopack host sharing'
      )
      expect(await browser.elementByCss('#provider-versions').text()).toBe(
        '1.2.0;0;7.0.0;1.2.0;0'
      )
      expect(await browser.elementByCss('#shared-message').text()).toBe(
        'webpack remote sharing'
      )
      expect(await browser.elementByCss('#remote-shared-message').text()).toBe(
        'webpack remote sharing'
      )
      expect(await browser.elementByCss('#strict-error').text()).toContain(
        'No satisfying shared module for remote-shared'
      )
      expect(await browser.elementByCss('#fallback-message').text()).toBe(
        'local fallback sharing'
      )
      expect(await browser.elementByCss('#default-shared-message').text()).toBe(
        'default shared fallback'
      )
      expect(await browser.elementByCss('#worker-message').text()).toBe(
        'hello from webpack fallback'
      )
      expect(await browser.elementByCss('#remote-exports').text()).toBe(
        'callable default | object default | live default:before:after | true'
      )
      expect(await browser.eval('globalThis.__mfFixtureLiveFactoryCalls')).toBe(
        1
      )
      expect(await browser.elementByCss('#remote-script-count').text()).toBe(
        '1'
      )
      expect(await browser.elementByCss('#union-range').text()).toBe(
        'range v1.5.0'
      )
      expect(await browser.elementByCss('#hyphen-range').text()).toBe(
        'range v2.3.0'
      )
      expect(await browser.elementByCss('#caret-range').text()).toBe(
        'range v1.5.0'
      )
      expect(await browser.elementByCss('#prefix-fallback').text()).toBe(
        'prefix fallback sharing'
      )
      expect(await browser.elementByCss('#eager-value').text()).toBe(
        'eager local sharing'
      )
    }, 15_000)
    const urls = (await browser.eval(
      `performance.getEntriesByType('resource').map((entry) => entry.name)`
    )) as string[]
    const origin = new URL(next.url).origin
    const scripts = urls.filter((url) => {
      const asset = new URL(url)
      return (
        asset.origin === origin &&
        asset.pathname.startsWith('/_next/static/') &&
        asset.pathname.endsWith('.js')
      )
    })
    const sources = await Promise.all(
      scripts.map((url) => fetch(url).then((response) => response.text()))
    )
    const clientOutput = sources.join('\n')
    expect(clientOutput).toContain('default shared fallback')
    expect(clientOutput).not.toContain('federation-build-only.tgz')
  })

  it('preserves the CommonJS value for a webpack share consumer', async () => {
    const browser = await next.browser('/')
    await retry(async () => {
      const result = await browser.elementByCss('#shared-commonjs').text()
      expect(result).not.toBe('loading')
    })
    expect(await browser.elementByCss('#shared-commonjs').text()).toBe(
      'class from Turbopack host sharing | marked CommonJS | live ESM:before:after'
    )
  })

  it('preserves CommonJS default imports for a Turbopack share consumer', async () => {
    const browser = await next.browser('/')
    await retry(async () => {
      expect(await browser.elementByCss('#consumed-commonjs').text()).not.toBe(
        'loading'
      )
    }, 15_000)
    expect(await browser.elementByCss('#consumed-commonjs').text()).toBe(
      'true | true | Turbopack host sharing'
    )
  })

  it('loads direct, wrapped and effect imports from a Pages route', async () => {
    const browser = await next.browser('/pages-federation-browser')
    await retry(async () => {
      expect(await browser.elementByCss('#remote-react-component').text()).toBe(
        'next/dynamic from webpack remote'
      )
      for (const selector of [
        '#federated-wrapper',
        '#pages-federated-effect',
      ]) {
        expect(await browser.elementByCss(selector).text()).toBe(
          'hello from Turbopack host sharing'
        )
      }
    })
  })

  it('loads a rebuilt remote after a browser reload', async () => {
    const browser = await next.browser('/rebuilt-remote')
    await retry(async () => {
      expect(await browser.elementByCss('#remote-message').text()).toBe(
        'hello from Turbopack host sharing'
      )
    }, 15_000)

    await next.patchFile(
      'remote/message.js',
      `import { value } from 'shared-value'
import { value as remoteShared } from 'remote-shared'

export const message = \`updated from \${value}\`
export { remoteShared }
`,
      async () => {
        await buildRemote(
          remoteContext,
          join(remoteOutput, 'browser'),
          remoteOrigin
        )
        await browser.refresh()
        await retry(async () => {
          expect(await browser.elementByCss('#remote-message').text()).toBe(
            'updated from Turbopack host sharing'
          )
        }, 15_000)
      }
    )
    await buildRemote(
      remoteContext,
      join(remoteOutput, 'browser'),
      remoteOrigin
    )
  })

  it('falls back when an existing script loaded without its container', async () => {
    const browser = await next.browser('/preloaded-remotes')
    await retry(async () => {
      expect(await browser.elementByCss('#fallback').text()).toBe(
        'hello from Turbopack host sharing'
      )
      expect(await browser.elementByCss('#missing').text()).toContain(
        'Timed out waiting for external script /no-container.js'
      )
    }, 40_000)
    expect(
      await browser.eval(
        `document.head.querySelectorAll('script[src="/no-container.js"]').length`
      )
    ).toBe(1)
  }, 45_000)

  it.each([
    ['head', 'within the deadline'],
    ['head', 'after fallback'],
    ['body', 'within the deadline'],
  ])(
    'handles a page-owned script in %s that completes %s',
    async (parent, completion) => {
      const entry = await next.readFile('remote-dist/browser/remoteEntry')
      let page!: PlaywrightPage
      let release!: () => void
      let requestPaused = false
      const responsePaused = new Promise<void>((resolve) => (release = resolve))
      try {
        await next.browser(`/preloaded-remotes?stalled&page-owned=${parent}`, {
          waitUntil: 'domcontentloaded',
          // The held script can block load, which the hydration helper waits for.
          waitHydration: false,
          async beforePageLoad(browserPage) {
            page = browserPage
            await page.clock.install()
            await page.addInitScript(() => {
              const listen = HTMLScriptElement.prototype.addEventListener
              HTMLScriptElement.prototype.addEventListener = function (
                this: HTMLScriptElement,
                ...args: Parameters<EventTarget['addEventListener']>
              ) {
                if (args[0] === 'load' && this.dataset.pageOwned === 'true') {
                  this.dataset.observed = 'true'
                }
                listen.apply(this, args)
              }
            })
            await page.route('**/stalled-catalog', async (route) => {
              requestPaused = true
              await responsePaused
              await route.fulfill({
                contentType: 'application/javascript',
                body: `${entry}\nglobalThis.stalledCatalog = catalog; document.body.dataset.remoteExecutions = String(Number(document.body.dataset.remoteExecutions || 0) + 1); document.currentScript.dataset.executed = 'true';`,
              })
            })
          },
        })
        const script = page.locator(
          `${parent} script[data-page-owned][data-observed]`
        )
        const importsStarted = page.locator(
          'script[data-page-owned][data-observed], script[src="/stalled-catalog"]:not([data-page-owned])'
        )
        await importsStarted.first().waitFor({ state: 'attached' })
        expect(
          await page.locator('script[src="/stalled-catalog"]').count()
        ).toBe(1)
        await script.waitFor({ state: 'attached' })
        await retry(() => expect(requestPaused).toBe(true))
        await page.clock.fastForward(6_000)
        // Use locators while the response is held; the browser helper waits for load.
        const fallback = page.locator('#fallback')
        expect(await fallback.textContent()).toBe('loading')
        const expectLoaded = () =>
          retry(async () => {
            expect(await fallback.textContent()).toBe(
              'hello from Turbopack host sharing'
            )
          })
        const fallbackScript = page.locator(
          'head script[src$="/browser/remoteEntry"]'
        )
        if (completion === 'after fallback') {
          await page.clock.fastForward(25_000)
          await expectLoaded()
          expect(await fallbackScript.count()).toBe(1)
        }
        const executed = page.locator(
          `${parent} script[data-page-owned][data-executed]`
        )
        expect(await executed.count()).toBe(0)
        release()
        await executed.waitFor({ state: 'attached' })
        await expectLoaded()
        expect(await fallbackScript.count()).toBe(
          completion === 'after fallback' ? 1 : 0
        )
        expect(
          await page.locator('script[src="/stalled-catalog"]').count()
        ).toBe(1)
        expect(
          await page.locator('body').getAttribute('data-remote-executions')
        ).toBe('1')
        expect(await script.count()).toBe(1)
      } finally {
        release()
      }
    }
  )

  it('tries the next candidate after a newly inserted script stalls', async () => {
    let page!: PlaywrightPage
    let release!: () => void
    let requestPaused = false
    const responsePaused = new Promise<void>((resolve) => (release = resolve))
    try {
      await next.browser('/preloaded-remotes?stalled', {
        waitUntil: 'domcontentloaded',
        // Like the page-owned cases, do not wait for load with the response held.
        waitHydration: false,
        async beforePageLoad(browserPage) {
          page = browserPage
          await page.clock.install()
          await page.route('**/stalled-catalog', async (route) => {
            requestPaused = true
            await responsePaused
            await route.fulfill({
              contentType: 'application/javascript',
              body: '// No container installed by this late response.',
            })
          })
        },
      })
      const pending = page.locator('head script[src="/stalled-catalog"]')
      await pending.waitFor({ state: 'attached' })
      await retry(() => expect(requestPaused).toBe(true))
      const fallback = page.locator('#fallback')
      await page.clock.fastForward(6_000)
      expect(await pending.count()).toBe(1)
      expect(await fallback.textContent()).toBe('loading')
      await page.clock.fastForward(25_000)
      await retry(async () => {
        expect(await pending.count()).toBe(0)
        expect(await fallback.textContent()).toBe(
          'hello from Turbopack host sharing'
        )
      })
    } finally {
      release()
    }
  })
})

async function writeSharedProvider(
  next: ReturnType<typeof nextTestSetup>['next']
) {
  // Use a package provider so the remote's strict range exercises inference.
  await next.patchFile(
    'node_modules/shared-value/package.json',
    JSON.stringify({ name: 'shared-value', version: '1.2.0', main: 'index.js' })
  )
  await next.patchFile(
    'node_modules/shared-value/index.js',
    `exports.value = 'Turbopack host sharing'
     exports.default = 'an own property, not the CommonJS default import'
     exports.self = () => module.exports`
  )
  for (const [name, filename, source] of [
    [
      'federation-shared-class',
      'index.cjs',
      `module.exports = class SharedClass {
         message = 'class from Turbopack host sharing'
         static self() { return module.exports }
       }`,
    ],
    [
      'federation-shared-marked',
      'index.cjs',
      `Object.defineProperty(exports, '__esModule', { value: true })
       exports.default = 'marked CommonJS'
       exports.self = () => module.exports`,
    ],
    [
      'federation-shared-esm',
      'index.mjs',
      `export let value = await Promise.resolve('before')
       export function update() { value = 'after' }
       export function reset() { value = 'before' }
       export default 'live ESM'`,
    ],
  ]) {
    await next.patchFile(
      `node_modules/${name}/package.json`,
      JSON.stringify({ name, version: '1.0.0', main: filename })
    )
    await next.patchFile(`node_modules/${name}/${filename}`, source)
  }
  for (const [name, version, value] of [
    ['default-shared', '1.0.0', 'default shared fallback'],
    ['alias-share', '1.0.0', 'wrong provider from node_modules'],
  ]) {
    await next.patchFile(
      `node_modules/${name}/package.json`,
      JSON.stringify({ name, version, main: 'index.js' })
    )
    await next.patchFile(
      `node_modules/${name}/index.js`,
      `exports.value = ${JSON.stringify(value)}`
    )
  }
  // The selected export lives below a type-only manifest. Webpack's strict
  // consumer must get the version from the package root, not the ESM marker.
  const aliasProvider = 'node_modules/aliased-shared-provider'
  await next.patchFile(
    `${aliasProvider}/package.json`,
    JSON.stringify({
      name: 'aliased-shared-provider',
      version: '2.1.0',
      exports: './dist/esm/index.js',
    })
  )
  await next.patchFile(
    `${aliasProvider}/dist/esm/package.json`,
    JSON.stringify({ type: 'module' })
  )
  await next.patchFile(
    `${aliasProvider}/dist/esm/index.js`,
    'export const value = "2.x provider chosen by the client resolver"'
  )
}

// @force-gate turbopack
describe('server-side webpack federation imports', () => {
  const { next, skipped, isNextDev } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    // These cases change the fixture on disk and assert local build diagnostics.
    skipDeployment: true,
    env: {
      MF_REMOTE_ORIGIN: 'http://localhost:1',
      NEXT_PUBLIC_MF_REMOTE_ORIGIN: 'http://localhost:1',
    },
  })
  if (skipped) return

  beforeAll(async () => {
    await writeSharedProvider(next)
  })

  async function expectRejectedRemote(
    runtime: 'nodejs' | 'edge' | 'component'
  ) {
    const diagnostic =
      'Module Federation remotes are only supported in browser client code'
    const pathname = `/server-federation-${runtime}`
    const entry = runtime === 'component' ? 'page.jsx' : 'route.js'
    const source =
      runtime === 'component'
        ? `import { message } from 'catalog/message'
           export default function Page() { return <p>{message}</p> }`
        : `import { message } from 'catalog/message'
           ${runtime === 'edge' ? "export const runtime = 'edge'" : ''}
           export function GET() { return new Response(message) }`
    await next.patchFile(`app${pathname}/${entry}`, source, async () => {
      if (isNextDev) {
        await next.start()
        try {
          const response = await next.fetch(pathname)
          expect(response.status).toBe(500)
          await retry(() => {
            expect(next.cliOutput).toContain(diagnostic)
          })
        } finally {
          await next.stop()
        }
      } else {
        const build = await next.build()
        expect(build.exitCode).not.toBe(0)
        expect(build.cliOutput).toContain(diagnostic)
      }
    })
  }

  it('rejects a remote in a Node.js route', async () => {
    await expectRejectedRemote('nodejs')
  })

  it.each([
    ['app', 'direct'],
    ['app', 're-export'],
    ['pages', 'direct'],
    ['pages', 're-export'],
    ['pages', 'SSR-enabled dynamic wrapper'],
  ])('rejects a static remote %s SSR import (%s)', async (router, kind) => {
    const pathname = `/static-federation-${router}`
    const appRouter = router === 'app'
    const reexport = kind === 're-export'
    const dynamicWrapper = kind === 'SSR-enabled dynamic wrapper'
    const page = appRouter ? `app${pathname}/page.js` : `pages${pathname}.js`
    const request = reexport
      ? appRouter
        ? '../../federation-reexport'
        : '../federation-reexport'
      : 'catalog/message'
    const diagnostic =
      'A static Module Federation import cannot be compiled for server rendering'
    const verify = async () => {
      await next.patchFile(
        page,
        dynamicWrapper
          ? `import dynamic from 'next/dynamic'
             const Wrapper = dynamic(() => import('../app/federated-wrapper'))
             export default function Page() { return <Wrapper /> }`
          : `${appRouter ? "'use client';" : ''}
             import { message } from '${request}'
             export default function Page() { return <p>{message}</p> }`,
        async () => {
          if (isNextDev) {
            await next.start()
            try {
              expect((await next.fetch(pathname)).status).toBe(500)
              if (!appRouter) {
                // In Pages dev, the browser subscription reports the issue.
                await next.browser(pathname)
              }
              await retry(() => expect(next.cliOutput).toContain(diagnostic))
            } finally {
              await next.stop()
            }
          } else {
            const build = await next.build()
            expect(build.exitCode).not.toBe(0)
            const expectedImporter = dynamicWrapper
              ? 'app/federated-wrapper.tsx'
              : reexport
                ? 'federation-reexport.js'
                : page
            const output = stripAnsi(build.cliOutput).replaceAll('\r\n', '\n')
            expect(output).toContain(
              `./${expectedImporter}\nError: ${diagnostic}`
            )
            expect(output).not.toContain(
              `./.turbopack-module-federation-browser-only.js\nError: ${diagnostic}`
            )
            expect(build.cliOutput).not.toContain(
              'Module Federation remotes are only supported in browser client code'
            )
          }
        }
      )
    }
    if (reexport) {
      await next.patchFile(
        'federation-reexport.js',
        `export { message } from 'catalog/message'`,
        verify
      )
    } else {
      await verify()
    }
  })

  it.each(['app', 'pages'])(
    'explains the SSR opt-out for an effect-imported wrapper in %s',
    async (router) => {
      const appRouter = router === 'app'
      const pathname = '/effect-federation-wrapper'
      const page = appRouter ? `app${pathname}/page.js` : `pages${pathname}.js`
      const wrapper = 'effect-federation-reexport.js'
      await next.patchFile(
        wrapper,
        `export { message } from 'catalog/message'`,
        async () => {
          await next.patchFile(
            page,
            `${appRouter ? "'use client';" : ''}
             import { useEffect } from 'react'
             export default function Page() {
               useEffect(() => {
                 import('${appRouter ? '../../' : '../'}effect-federation-reexport')
               }, [])
               return <p>Browser effect</p>
             }`,
            async () => {
              if (isNextDev) {
                // Dev serves this route; the production graph reports the issue.
                await next.start()
                try {
                  expect((await next.fetch(pathname)).status).toBe(200)
                } finally {
                  await next.stop()
                }
              } else {
                const build = await next.build()
                const output = stripAnsi(build.cliOutput).replaceAll(
                  '\r\n',
                  '\n'
                )
                expect(build.exitCode).not.toBe(0)
                expect(output).toContain(
                  `./${wrapper}\nError: A static Module Federation import cannot be compiled for server rendering`
                )
                expect(output).toContain(
                  'dynamically import the remote specifier itself'
                )
                expect(output).toContain(
                  'use next/dynamic with ssr: false for that component'
                )
              }
            }
          )
        }
      )
    }
  )

  it('reports the malformed manifest of a shared provider', async () => {
    const manifest =
      'node_modules/aliased-shared-provider/dist/esm/package.json'
    const expectInvalidManifest = (output: string) => {
      const normalized = stripAnsi(output).replaceAll('\\', '/')
      // Package resolution rejects the malformed manifest before federation reads it.
      expect(normalized).toContain(`./${manifest}:`)
      expect(normalized).toContain(
        'package.json is not parseable: invalid JSON: key must be a string'
      )
    }

    if (isNextDev) {
      await next.start()
      try {
        // Load the page before breaking the provider so the client is connected
        // to the dev server when Turbopack reports the compile error.
        await next.browser('/')
        expect((await next.fetch('/')).status).toBe(200)
        await next.patchFile(manifest, '{invalid', async () => {
          await retry(() => expectInvalidManifest(next.cliOutput))
        })
      } finally {
        await next.stop()
      }
    } else {
      await next.patchFile(manifest, '{invalid', async () => {
        const build = await next.build()
        expect(build.exitCode).not.toBe(0)
        expectInvalidManifest(build.cliOutput)
      })
    }
  })

  it.each([false, true])(
    'names the missing shared provider request (eager=%s)',
    async (eager) => {
      const request = '@federation-test/missing-provider'
      const config = await next.readFile('next.config.js')
      await next.patchFile(
        'next.config.js',
        `${config}
         module.exports.experimental.turbopackModuleFederation.shared = {
           'shared-alias': { import: '${request}', eager: ${eager} },
         }`,
        async () => {
          const expectMissingProvider = (output: string) => {
            expect(stripAnsi(output)).toContain(`Can't resolve '${request}'`)
          }
          const pathname = '/missing-federation-provider'
          await next.patchFile(
            `app${pathname}/page.js`,
            `'use client'
             import { useEffect } from 'react'
             export default function Page() {
               useEffect(() => {
                 // Dev compiles the lazy provider only when a container calls get().
                 globalThis.catalog = {
                   init(scope) { return scope['shared-alias']['0'].get() },
                 }
                 import('catalog/message').catch(() => {})
               }, [])
               return <p>Loading a missing shared provider</p>
             }`,
            async () => {
              if (isNextDev) {
                await next.start()
                try {
                  await next.browser(pathname)
                  await retry(() => expectMissingProvider(next.cliOutput))
                } finally {
                  await next.stop()
                }
              } else {
                const build = await next.build()
                expect(build.exitCode).not.toBe(0)
                expectMissingProvider(build.cliOutput)
              }
            }
          )
        }
      )
    }
  )

  it('reports a user diagnostic for invalid shared range shorthand', async () => {
    const diagnostic =
      "Module Federation shared entry 'react' has an invalid version range"
    await next.patchFile(
      'next.config.js',
      `module.exports = { experimental: { turbopackModuleFederation: {
        shared: { react: '^not-a-range' }
      } } }`,
      async () => {
        if (isNextDev) {
          await next.start()
          try {
            await next.browser('/')
            await retry(() => expect(next.cliOutput).toContain(diagnostic))
          } finally {
            await next.stop()
          }
        } else {
          const build = await next.build()
          expect(build.exitCode).not.toBe(0)
          expect(build.cliOutput).toContain(diagnostic)
          expect(build.cliOutput).not.toContain(
            'An unexpected Turbopack error occurred'
          )
        }
      }
    )
  })

  // Edge Runtime is not supported with Cache Components.
  // @force-gate !cacheComponents
  it('rejects a remote in an Edge route', async () => {
    await expectRejectedRemote('edge')
  })

  it('rejects a remote in a Server Component', async () => {
    await expectRejectedRemote('component')
  })
})

// @force-gate turbopack
describe('classic eager federation shares with a webpack remote', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    // The fixture runs a separate local webpack server.
    skipDeployment: true,
  })
  if (skipped) return

  let remoteServer: Server | undefined

  beforeAll(async () => {
    const remotePort = await findPort()
    const origin = `http://localhost:${remotePort}`
    const output = join(next.testDir, 'eager-remote-dist')
    const providerSources = {
      'eager-class': {
        file: 'index.cjs',
        content: `module.exports = class SharedClass {
          message = 'host class'; static self() { return module.exports }
        }`,
      },
      'eager-marked': {
        file: 'index.cjs',
        content: `Object.defineProperty(exports, '__esModule', { value: true });
          exports.default = 'marked host value'; exports.self = () => module.exports;
          exports.then = () => { throw new Error('Shared export was assimilated') };`,
      },
      'eager-esm': {
        file: 'index.mjs',
        content: `export let value = 'before';
          export function reset() { value = 'before' }
          export function update() { value = 'after' }`,
      },
      'eager-async': {
        file: 'index.mjs',
        content: `export const value = await Promise.resolve('async')`,
      },
      'eager-transitive': {
        file: 'index.mjs',
        content: `export { value } from '../eager-async/index.mjs'`,
      },
    }
    const names = Object.keys(providerSources)
    await writeSharedProvider(next)
    for (const [name, { file, content }] of Object.entries(providerSources)) {
      await next.patchFile(
        `node_modules/${name}/package.json`,
        JSON.stringify({
          name,
          version: '1.0.0',
          ...(name === 'eager-class'
            ? { exports: { import: './index.cjs', require: './wrong.cjs' } }
            : { main: file }),
        })
      )
      await next.patchFile(`node_modules/${name}/${file}`, content)
    }
    await next.patchFile(
      'node_modules/eager-class/wrong.cjs',
      `throw new Error('A share must resolve with import conditions')`
    )
    await next.patchFile(
      'remote/eager-exports.cjs',
      `const Value = require('eager-class');
       const marked = require('eager-marked');
       const esm = require('eager-esm');
       esm.reset();
       const before = esm.value;
       esm.update();
       exports.message = [new Value().message, Value.self() === Value,
         marked.default, marked.self() === marked, before, esm.value].join(' | ');`
    )
    for (const name of ['eager-async', 'eager-transitive']) {
      await next.patchFile(
        `remote/${name}.cjs`,
        `exports.message = require('${name}').value`
      )
    }
    await new Promise<void>((resolve, reject) => {
      webpack(
        {
          mode: 'development',
          context: join(next.testDir, 'remote'),
          entry: {},
          target: 'web',
          output: {
            path: output,
            publicPath: `${origin}/`,
            uniqueName: 'webpack-eager-catalog',
            asyncChunks: false,
            globalObject: 'globalThis',
          },
          plugins: [
            new webpack.container.ModuleFederationPlugin({
              name: 'eagerCatalog',
              filename: 'remoteEntry.js',
              exposes: {
                './exports': './eager-exports.cjs',
                './async': './eager-async.cjs',
                './transitive': './eager-transitive.cjs',
              },
              shared: Object.fromEntries(
                names.map((name) => [
                  name,
                  {
                    import: false,
                    eager: true,
                    strictVersion: true,
                    requiredVersion: '1.0.0',
                  },
                ])
              ),
            }),
          ],
        },
        (error, stats) => {
          if (error) return reject(error)
          if (stats?.hasErrors()) {
            return reject(new Error(stats.toString({ errors: true })))
          }
          resolve()
        }
      )
    })
    remoteServer = await startStaticServer(output, undefined, remotePort)
    const config = (await next.readFile('next.config.js')).replaceAll(
      `\${process.env.MF_REMOTE_ORIGIN}`,
      origin
    )
    // Keep the ordinary imports in this fixture out of consumer resolution.
    const eagerShares = Object.fromEntries(
      names.map((name) => [
        `provider-${name}`,
        { import: name, shareKey: name, eager: true },
      ])
    )
    await next.patchFile(
      'next.config.js',
      `${config}
       const federation = module.exports.experimental.turbopackModuleFederation
       federation.remotes.push({ eagerCatalog: 'eagerCatalog@${origin}/remoteEntry.js' })
       Object.assign(federation.shared, ${JSON.stringify(eagerShares)})`
    )
    await next.patchFile(
      'app/eager-federation/page.js',
      `'use client'
       import { useEffect, useState } from 'react'
       const requests = {
         exports: () => import('eagerCatalog/exports'),
         direct: () => import('eagerCatalog/async'),
         transitive: () => import('eagerCatalog/transitive'),
       }
       export default function Page() {
         const [results, setResults] = useState({})
         useEffect(() => {
           const report = (key, value) => setResults(previous => ({ ...previous, [key]: value }))
           import('eager-class').then(async before => {
             await Promise.all(Object.entries(requests).map(async ([key, load]) => {
               try { report(key, (await load()).message) }
               catch (error) { report(key, error.message) }
             }))
             const after = await import('eager-class')
             report('ordinary', [before === after, before !== before.default,
               before.default === before.default.self()].join(' | '))
           })
         }, [])
         return [...Object.keys(requests), 'ordinary'].map(key => (
           <p key={key} id={key}>{results[key] || 'loading'}</p>
         ))
       }`
    )
    await next.start()
  })

  afterAll(async () => {
    const server = remoteServer
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        server.closeAllConnections()
      })
    }
  })

  it('returns synchronous factories and rejects asynchronous evaluation', async () => {
    expect(await next.readFile('eager-remote-dist/remoteEntry.js')).toContain(
      'Shared module is not available for eager consumption:'
    )
    const browser = await next.browser('/eager-federation')
    await retry(async () => {
      expect(await browser.elementByCss('#ordinary').text()).toBe(
        'true | true | true'
      )
      expect(await browser.elementByCss('#exports').text()).toBe(
        'host class | true | marked host value | true | before | after'
      )
      for (const [element, share] of [
        ['direct', 'eager-async'],
        ['transitive', 'eager-transitive'],
      ]) {
        const error = await browser.elementByCss(`#${element}`).text()
        expect(error).toContain(
          `Module Federation shared provider '${share}' requires asynchronous module evaluation`
        )
        expect(error).toContain('Set eager: false for this share.')
        expect(error).not.toContain(
          'Shared module is not available for eager consumption'
        )
      }
    })
  })
})

// @force-gate turbopack
describe('local Module Federation shared consumption', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'shared-only'),
  })

  it('loads a local shared fallback without remotes or exposes', async () => {
    const browser = await next.browser('/')
    await retry(async () => {
      expect(await browser.elementByCss('#value').text()).toBe(
        'local shared fallback'
      )
      expect(await browser.elementByCss('#shared-pair').text()).toBe(
        'local shared fallback, second local shared fallback'
      )
    })
  })
})
