import { mkdir, rm, writeFile } from 'fs/promises'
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
          new webpack.container.ModuleFederationPlugin({
            name: worker ? 'workerCatalog' : 'catalog',
            filename: 'remoteEntry.js',
            exposes: {
              './component': './component.js',
              './message': './message.js',
              './versions': './versions.js',
            },
            shared: worker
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

// @force-gate turbopack
describe('turbopack module federation with a webpack remote', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    dependencies: { '@module-federation/runtime-tools': '2.9.0' },
    skipStart: true,
    // The separately launched webpack server is not reachable from a deployed fixture.
    skipDeployment: true,
  })
  let remoteServer: Server
  let sharedPackage: string
  let remoteOrigin: string
  let remoteContext: string
  let remoteOutput: string

  beforeAll(async () => {
    const remotePort = await findPort()
    sharedPackage = join(next.testDir, 'node_modules', 'default-shared')
    await mkdir(sharedPackage, { recursive: true })
    await writeFile(
      join(sharedPackage, 'package.json'),
      JSON.stringify({
        name: 'default-shared',
        version: '1.0.0',
        main: 'index.js',
      })
    )
    await writeFile(
      join(sharedPackage, 'index.js'),
      `export const value = 'default shared fallback'`
    )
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
    // Use a package provider so the remote's strict range exercises inference.
    await next.patchFile(
      'node_modules/shared-value/package.json',
      JSON.stringify({
        name: 'shared-value',
        version: '1.2.0',
        main: 'index.js',
      })
    )
    await next.patchFile(
      'node_modules/shared-value/index.js',
      'exports.value = "Turbopack host sharing"'
    )
    if (isNextDev) {
      // Dev compiles these only when requested. Install them before startup so
      // the request doesn't race publishing a newly added route.
      for (const runtime of ['nodejs', 'edge', 'component'] as const) {
        const { file, source } = rejectedRemoteEntry(runtime)
        await next.patchFile(file, source)
      }
    }
    await next.start()
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      remoteServer.close((error) => (error ? reject(error) : resolve()))
      // Browser connections can remain open until the Next.js fixture is destroyed.
      remoteServer.closeAllConnections()
    })
    await rm(sharedPackage, { recursive: true, force: true })
    delete process.env.MF_REMOTE_ORIGIN
    delete process.env.NEXT_PUBLIC_MF_REMOTE_ORIGIN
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
      expect(await browser.elementByCss('#remote-react-component').text()).toBe(
        'next/dynamic from webpack remote'
      )
      expect(await browser.elementByCss('#host-shared-message').text()).toBe(
        'Turbopack host sharing'
      )
      expect(await browser.elementByCss('#provider-versions').text()).toBe(
        '1.2.0;0;7.0.0'
      )
      expect(await browser.elementByCss('#static-shared-value').text()).toBe(
        'Turbopack host sharing'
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
    })
    expect(
      await browser.eval(
        `performance.getEntriesByType('resource').some((entry) => entry.name.includes('/missing/remoteEntry.js'))`
      )
    ).toBe(true)
  })

  it('loads a rebuilt remote after a browser reload', async () => {
    const browser = await next.browser('/')
    await browser.waitForElementByCss('#remote-message[data-settled="true"]')
    await retry(async () => {
      expect(await browser.elementByCss('#remote-message').text()).toBe(
        'hello from Turbopack host sharing'
      )
    })

    await next.patchFile(
      'remote/message.js',
      `import { value } from 'shared-value'
import { value as remoteShared } from 'remote-shared'

export const message = \`updated from \${value}\`
export { remoteShared }
`
    )
    await buildRemote(
      remoteContext,
      join(remoteOutput, 'browser'),
      remoteOrigin
    )
    await browser.refresh()
    await browser.waitForElementByCss('#remote-message[data-settled="true"]')

    await retry(async () => {
      expect(await browser.elementByCss('#remote-message').text()).toBe(
        'updated from Turbopack host sharing'
      )
    })
  })

  function rejectedRemoteEntry(runtime: 'nodejs' | 'edge' | 'component') {
    const pathname = `/server-federation-${runtime}`
    const entry = runtime === 'component' ? 'page.jsx' : 'route.js'
    const source =
      runtime === 'component'
        ? `import { message } from 'catalog/message'
           export default function Page() { return <p>{message}</p> }`
        : `import { message } from 'catalog/message'
           export const runtime = '${runtime}'
           export function GET() { return new Response(message) }`
    return { pathname, file: `app${pathname}/${entry}`, source }
  }

  async function expectRejectedRemote(
    runtime: 'nodejs' | 'edge' | 'component'
  ) {
    const diagnostic =
      'Module Federation remotes are only supported in browser client code'
    const { pathname, file, source } = rejectedRemoteEntry(runtime)
    if (isNextDev) {
      const outputStart = next.cliOutput.length
      expect((await next.fetch(pathname)).status).toBe(500)
      await retry(() => {
        expect(next.cliOutput.slice(outputStart)).toContain(diagnostic)
      })
    } else {
      await next.patchFile(file, source, async () => {
        await next.stop()
        const build = await next.build()
        expect(build.exitCode).not.toBe(0)
        expect(build.cliOutput).toContain(diagnostic)
      })
    }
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
