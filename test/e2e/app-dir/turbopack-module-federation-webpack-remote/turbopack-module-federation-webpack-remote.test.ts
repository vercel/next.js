import { copyFile } from 'fs/promises'
import { join } from 'path'
import type { Server } from 'http'
import { nextTestSetup } from 'e2e-utils'
import { findPort, retry, startStaticServer } from 'next-test-utils'
import { observeRemoteScripts } from '../../../lib/observe-federation-remote-scripts'

const webpack = require('next/dist/compiled/webpack/webpack')
  .webpack as typeof import('webpack')

async function buildRemote(
  context: string,
  outputPath: string,
  remoteOrigin: string,
  worker = false,
  factory?: { path: string; global: string; exposes: Record<string, string> }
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
          publicPath: `${remoteOrigin}/${factory?.path ?? (worker ? 'worker' : 'browser')}/`,
          uniqueName:
            factory?.path ??
            (worker ? 'webpack-worker-catalog' : 'webpack-catalog'),
          chunkLoading: worker ? 'import-scripts' : 'jsonp',
          globalObject: 'globalThis',
        },
        plugins: [
          new webpack.container.ModuleFederationPlugin({
            name: factory?.global ?? (worker ? 'workerCatalog' : 'catalog'),
            filename: 'remoteEntry.js',
            exposes: factory?.exposes ?? {
              './component': './component.js',
              './message': './message.js',
              './alias-message': './alias-message.js',
              './standalone-message': './standalone-message.js',
            },
            shared: factory
              ? {}
              : {
                  'alias-share': {
                    import: false,
                    strictVersion: true,
                    requiredVersion: '^2.0.0',
                  },
                  ...(worker
                    ? {}
                    : {
                        react: { singleton: true, requiredVersion: false },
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
    dependencies: { '@module-federation/runtime-tools': '2.9.0' },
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
    const fallbackExposes = {
      './message': './factory-fallback.js',
      './reject': './factory-fallback.js',
      './fallback-only': './factory-fallback.js',
    }
    for (const factory of [
      {
        path: 'factory-primary',
        global: 'factoryPrimary',
        exposes: {
          './message': './factory-error.js',
          './reject': './factory-reject.js',
          './async': './factory-async-message.js',
          './primary-only': './standalone-message.js',
        },
      },
      {
        path: 'factory-fallback',
        global: 'factoryFallback',
        exposes: fallbackExposes,
      },
      {
        path: 'factory-same-global',
        global: 'factoryPrimary',
        exposes: fallbackExposes,
      },
    ] satisfies Array<NonNullable<Parameters<typeof buildRemote>[4]>>) {
      await buildRemote(
        remoteContext,
        join(remoteOutput, factory.path),
        remoteOrigin,
        false,
        factory
      )
    }
    await copyFile(
      join(next.testDir, 'public/no-container.js'),
      join(remoteOutput, 'no-container.js')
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

  async function factoryScenario(name: string) {
    const browser = await next.browser(`/factories#${name}`)
    await browser.waitForElementByCss('#factory-result[data-settled="true"]')
    const text = await browser.elementByCss('#factory-result').text()
    return { browser, result: JSON.parse(text) }
  }

  it('runs and awaits the selected factory without falling back after an execution error', async () => {
    const { browser, result } = await factoryScenario('execution')
    expect(result).toEqual({
      sync: 'synchronous webpack factory failure',
      async: 'asynchronous webpack factory failure',
      message: 'awaited webpack factory',
      fallbackCalls: 0,
    })
    expect(await browser.eval('globalThis.__factoryLookups')).toEqual([
      'factoryCatalog/message',
      'factoryCatalog/reject',
      'factoryCatalog/async',
    ])
    expect(
      await browser.eval(
        `performance.getEntriesByType('resource').some(({name}) => new URL(name).pathname === '/factory-fallback/remoteEntry.js')`
      )
    ).toBe(false)
  })

  it('keeps the primary registration after an exposure uses a fallback', async () => {
    const { result } = await factoryScenario('ordering')
    expect(result).toEqual({
      fallback: 'webpack factory fallback',
      primary: 'hello from the script fallback',
      collision: 'hello from the script fallback',
    })
  })

  it('only uses a same-global fallback when no conflicting container is installed', async () => {
    const { browser, result } = await factoryScenario('same-global')
    expect(result).toEqual({
      available: 'webpack factory fallback',
      guard: expect.stringContaining(
        'container global factoryPrimary is already active'
      ),
      continues: 'webpack factory fallback',
    })
    expect(
      await browser.eval(
        `performance.getEntriesByType('resource').map(({name}) => new URL(name).pathname).filter((path) => ['/missing-factory/remoteEntry.js', '/factory-same-global/remoteEntry.js'].includes(path))`
      )
    ).toEqual(['/missing-factory/remoteEntry.js'])
  })

  it('uses the factory hook only for generated imports and preserves recovered exports', async () => {
    const { browser, result } = await factoryScenario('recovery')
    expect(result).toEqual({
      object: 'recovered object',
      callable: 'recovered callable',
      ordinary: 'hello from the script fallback',
      direct: 'hello from the script fallback',
      empty: expect.stringContaining(
        'Failed to load federated module factoryCatalog/recovered-empty'
      ),
    })
    expect(await browser.eval('globalThis.__factoryPayloads')).toEqual([
      { id: 'factoryCatalog/primary-only', module: false, factory: true },
      { id: 'factoryCatalog/primary-only', module: true, factory: false },
    ])
  })

  it('loads a module exposed by webpack', async () => {
    const browser = await next.browser('/', {
      beforePageLoad: observeRemoteScripts(
        `${remoteOrigin}/browser/remoteEntry.js`
      ),
    })
    await browser.waitForElementByCss('#remote-message[data-settled="true"]')
    await retry(async () => {
      expect(await browser.elementByCss('#remote-message').text()).toBe(
        'hello from Turbopack host sharing'
      )
      expect(await browser.elementByCss('#remote-react-component').text()).toBe(
        'next/dynamic from webpack remote'
      )
      expect(await browser.elementByCss('#enhanced-runtime-name').text()).toBe(
        'nextHost'
      )
      expect(
        await browser.elementByCss('#enhanced-runtime-isolation').text()
      ).toBe('isolated')
      expect(
        await browser.elementByCss('#enhanced-share-strategy').text()
      ).toBe('version-first')
      expect(
        await browser.elementByCss('#enhanced-dynamic-message').text()
      ).toBe('hello from Turbopack host sharing')
      expect(await browser.elementByCss('#enhanced-plugin-marker').text()).toBe(
        'plugin ran'
      )
      expect(
        await browser.elementByCss('#enhanced-fallback-remote').text()
      ).toBe('hello from Turbopack host sharing')
      expect(await browser.elementByCss('#static-shared-value').text()).toBe(
        'Turbopack host sharing'
      )
      expect(await browser.elementByCss('#aliased-provider').text()).toBe(
        '2.x provider chosen by the client resolver'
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
      expect(
        await browser.eval('window.__countFederationRemoteScripts()')
      ).toBe(1)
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
    expect(
      await browser.eval(
        `performance.getEntriesByType('resource').some((entry) => entry.name.includes('/missing/remoteEntry.js'))`
      )
    ).toBe(true)
  })

  it('loads a rebuilt remote after a browser reload', async () => {
    const browser = await next.browser('/')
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

  async function openWithLoadedScript() {
    const url = `${remoteOrigin}/no-container.js`
    const browser = await next.browser('/preloaded-remotes', {
      beforePageLoad: observeRemoteScripts(url),
    })
    // Insert exactly one tag and wait for it to finish before requesting the remote.
    await browser.eval(`new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.onload = resolve;
      script.onerror = reject;
      script.src = ${JSON.stringify(url)};
      document.head.appendChild(script);
    })`)
    return browser
  }

  it('falls back when an existing script loaded without its container', async () => {
    const browser = await openWithLoadedScript()
    await browser.elementByCss('#load-fallback').click()
    await retry(async () => {
      expect(await browser.elementByCss('#fallback').text()).toBe(
        'hello from the script fallback'
      )
    }, 35_000)
    expect(await browser.eval('window.__countFederationRemoteScripts()')).toBe(
      1
    )
  })

  it('reports a missing container after an existing script has loaded', async () => {
    const browser = await openWithLoadedScript()
    await browser.elementByCss('#load-missing').click()
    await retry(async () => {
      expect(await browser.elementByCss('#missing').text()).toMatch(
        /RUNTIME-00[18]/
      )
    }, 35_000)
    expect(await browser.eval('window.__countFederationRemoteScripts()')).toBe(
      1
    )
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
    'exports.value = "Turbopack host sharing"'
  )
  for (const [name, version, value] of [
    ['default-shared', '1.0.0', 'default shared fallback'],
    ['alias-share', '1.0.0', 'wrong provider from node_modules'],
    [
      'aliased-shared-provider',
      '2.1.0',
      '2.x provider chosen by the client resolver',
    ],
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
}

// @force-gate turbopack
describe('server-side webpack federation imports', () => {
  const { next, skipped, isNextDev } = nextTestSetup({
    files: __dirname,
    dependencies: { '@module-federation/runtime-tools': '2.9.0' },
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
           export const runtime = '${runtime}'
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

  // Edge Runtime is not supported with Cache Components.
  // @force-gate !cacheComponents
  it('rejects a remote in an Edge route', async () => {
    await expectRejectedRemote('edge')
  })

  it('rejects a remote in a Server Component', async () => {
    await expectRejectedRemote('component')
  })
})
