import type { ChildProcess } from 'child_process'
import type { Server } from 'http'
import { symlink, writeFile } from 'fs/promises'
import { join } from 'path'
import execa from 'execa'
import type { Page as PlaywrightPage } from 'playwright'
import { FileRef, isNextDeploy, nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findPort,
  killApp,
  launchApp,
  nextStart,
  retry,
  startStaticServer,
} from 'next-test-utils'

const remoteEntryPath = '/_next/static/nested/nextRemote.js'

const webpack = require('next/dist/compiled/webpack/webpack')
  .webpack as typeof import('webpack')

async function buildWebpackHost(
  context: string,
  outputPath: string,
  remoteUrl: string
) {
  await new Promise<void>((resolve, reject) => {
    webpack(
      {
        mode: 'development',
        context,
        entry: './index.js',
        output: {
          path: outputPath,
          publicPath: 'auto',
          uniqueName: 'webpack-host',
        },
        plugins: [
          new webpack.container.ModuleFederationPlugin({
            name: 'webpackHost',
            remotes: {
              nextRemote: `nextRemote@${remoteUrl}`,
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
  await writeFile(
    join(outputPath, 'index.html'),
    '<p id="webpack-message">loading</p><script src="/main.js"></script>'
  )
}

const isTurbopack = Boolean(process.env.IS_TURBOPACK_TEST)
// This test launches a second local Next.js server, which deployed fixtures cannot reach.
// Cache Components runs in an additional experimental mode that does not yet expose
// Turbopack's project-global federation endpoint.
const describeTurbopack =
  isTurbopack && !process.env.__NEXT_CACHE_COMPONENTS && !isNextDeploy
    ? describe
    : describe.skip

describeTurbopack('turbopack module federation between Next.js apps', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    // A second local Next.js server is not reachable from a deployed fixture.
    skipDeployment: true,
  })
  let remoteServer: ChildProcess
  let remoteOrigin: string
  let webpackHostServer: Server
  let webpackHostOrigin: string

  beforeAll(async () => {
    const remotePort = await findPort()
    remoteOrigin = `http://localhost:${remotePort}`
    const remoteDir = join(next.testDir, 'remote')
    await symlink(
      join(next.testDir, 'node_modules'),
      join(remoteDir, 'node_modules')
    )
    if (isNextDev) {
      remoteServer = await launchApp(remoteDir, remotePort)
    } else {
      await execa(
        'node',
        [join(next.testDir, 'node_modules/next/dist/bin/next'), 'build'],
        {
          cwd: remoteDir,
          env: {
            ...process.env,
            NEXT_TEST_MODE: undefined,
            // packages/next/types/global.d.ts narrows NODE_ENV, but the child must inherit none.
            NODE_ENV: undefined as NodeJS.ProcessEnv['NODE_ENV'],
            __NEXT_SHOW_IGNORE_LISTED: 'true',
          },
        }
      )
      remoteServer = await nextStart(remoteDir, remotePort, {
        disableAutoSkewProtection: true,
      })
    }
    const response = await fetchViaHTTP(remotePort, '/')
    if (response.status !== 200) {
      throw new Error(`Remote server returned status ${response.status}`)
    }
    process.env.MF_REMOTE_URL = `${remoteOrigin}${remoteEntryPath}`

    const webpackHostPort = await findPort()
    webpackHostOrigin = `http://localhost:${webpackHostPort}`
    const webpackHostOutput = join(next.testDir, 'webpack-host-dist')
    await buildWebpackHost(
      join(next.testDir, 'webpack-host'),
      webpackHostOutput,
      process.env.MF_REMOTE_URL
    )
    webpackHostServer = await startStaticServer(
      webpackHostOutput,
      undefined,
      webpackHostPort
    )
    await next.start()
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      webpackHostServer.close((error) => (error ? reject(error) : resolve()))
    })
    await killApp(remoteServer)
    delete process.env.MF_REMOTE_URL
  })

  it('registers a shared provider from an expose-only container', async () => {
    let page!: PlaywrightPage
    await next.browser('/', {
      baseUrl: remoteOrigin,
      beforePageLoad(browserPage) {
        page = browserPage
      },
    })
    await page.addScriptTag({ url: `${remoteOrigin}${remoteEntryPath}` })
    expect(
      await page.evaluate(async () => {
        type Provider = { get(): (() => unknown) | Promise<() => unknown> }
        type ShareScope = Record<string, Record<string, Provider>>
        const scope: ShareScope = {}
        const container: { init(scope: ShareScope): void | Promise<void> } =
          Reflect.get(globalThis, 'nextRemote')
        await container.init(scope)
        const get = (key: string) => scope[key]['1.0.0'].get()
        const message = (await get('producer-share'))() as { message: string }
        const eager = get('producer-class-eager')
        const lazy = await get('producer-class-lazy')
        const ProviderClass = lazy() as new () => { message(): string }
        let eagerAsyncError: string | undefined
        try {
          void get('producer-async-eager')
        } catch (error) {
          eagerAsyncError = String(error)
        }
        const esm = (await get('producer-async-lazy'))() as {
          message: string
          changeMessage(): void
        }
        const before = esm.message
        esm.changeMessage()
        return {
          message: message.message,
          syncFactory: typeof eager === 'function',
          sameClass: typeof eager === 'function' && eager() === ProviderClass,
          classMessage:
            typeof ProviderClass === 'function'
              ? new ProviderClass().message()
              : null,
          eagerAsyncError,
          bindings: [before, esm.message],
        }
      })
    ).toEqual({
      message: 'shared by the expose-only producer',
      syncFactory: true,
      sameClass: true,
      classMessage: 'original CommonJS class',
      eagerAsyncError: expect.stringMatching(
        /shared provider 'producer-async-eager'.*Set eager: false/
      ),
      bindings: ['before', 'after'],
    })
  })

  it('rejects an automatic chunk base without an active classic script', async () => {
    const browser = await next.browser('/', { baseUrl: remoteOrigin })
    // ES modules do not have a document.currentScript. The classic remote entry
    // must reject this unsupported context instead of guessing a chunk base.
    const result =
      await browser.eval(`import(${JSON.stringify(remoteEntryPath)}).then(
      () => null,
      (error) => error.message
    )`)
    expect(result).toBe(
      'Cannot determine the Turbopack chunk base without a current script URL'
    )
  })

  it('loads a module exposed by another Next.js app', async () => {
    const browser = await next.browser('/')
    await retry(async () => {
      expect(await browser.elementByCss('#remote-message').text()).toBe(
        'hello from Next.js'
      )
    }, 15_000)

    // The exposed module lives in its own async chunk, fetched from the producer's origin
    // rather than from the host that loaded the remote entry.
    const remoteChunks = await browser.eval(
      `performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => name.startsWith(${JSON.stringify(remoteOrigin + '/_next/static/chunks/mf/')}) && !name.includes('/nested/nextRemote.js'))`
    )
    expect(remoteChunks).not.toEqual([])

    if (!isNextDev) {
      const sources = await Promise.all(
        [process.env.MF_REMOTE_URL!, ...(remoteChunks as string[])].map((url) =>
          fetch(url).then((response) => response.text())
        )
      )
      const federationOutput = sources.join('\n')
      expect(federationOutput).not.toContain(
        'MODULE_FEDERATION_UNUSED_EXPORT_SHOULD_BE_REMOVED'
      )
      expect(federationOutput).not.toContain('remote/lib/message.js')
    }
  })

  it('exposes the module to a webpack host', async () => {
    const browser = await next.browser('/', { baseUrl: webpackHostOrigin })
    await retry(async () => {
      expect(await browser.elementByCss('#webpack-message').text()).toBe(
        'hello from Next.js'
      )
    }, 15_000)
  })
})

// This intentionally invalid build cannot produce a deployment.
const describeInvalidProducer =
  isTurbopack && !isNextDeploy ? describe : describe.skip

describeInvalidProducer('Pages-only Module Federation producer', () => {
  const { next, isNextDev } = nextTestSetup({
    files: {
      'pages/index.tsx': new FileRef(join(__dirname, 'remote/app/page.tsx')),
    },
    nextConfig: {
      experimental: {
        turbopackModuleFederation: {
          name: 'pagesOnly',
          exposes: { './page': './pages/index.tsx' },
        },
      },
    },
    skipStart: true,
    skipDeployment: true,
  })

  it('reports that publishing requires an App Router directory', async () => {
    const diagnostic =
      'Module Federation exposes require an App Router directory'
    if (isNextDev) {
      await next.start()
      try {
        const response = await next.fetch('/')
        expect(response.status).toBe(500)
        expect(await response.text()).toContain(diagnostic)
      } finally {
        await next.stop()
      }
    } else {
      const build = await next.build()
      expect(build.exitCode).not.toBe(0)
      expect(build.cliOutput).toContain(diagnostic)
    }
  })
})
