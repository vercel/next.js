import { cp, readFile, symlink, writeFile } from 'fs/promises'
import { join } from 'path'
import { load } from 'cheerio'
import execa from 'execa'
import type { ChildProcess } from 'child_process'
import type { Page as PlaywrightPage } from 'playwright'
import { FileRef, isNextDeploy, nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findPort,
  killApp,
  launchApp,
  nextStart,
  retry,
  runNextCommandDev,
  startStaticServer,
} from 'next-test-utils'

const remoteEntryPath = '/_next/static/nested/nextRemote.js'
const webpack = require('next/dist/compiled/webpack/webpack')
  .webpack as typeof import('webpack')

const isTurbopack = Boolean(process.env.IS_TURBOPACK_TEST)
// This test launches a second local Next.js server, which deployed fixtures cannot reach.
const describeTurbopack =
  isTurbopack && !isNextDeploy ? describe : describe.skip

describeTurbopack('turbopack module federation between Next.js apps', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    // A second local Next.js server is not reachable from a deployed fixture.
    skipDeployment: true,
  })
  let remoteServer: ChildProcess
  let remotePort: number
  let remoteOutput = ''

  async function expectStaticCacheHeaders(port: number) {
    const entryResponse = await fetchViaHTTP(port, remoteEntryPath)
    expect(entryResponse.status).toBe(200)
    expect(entryResponse.headers.get('cache-control')).toBe(
      'no-cache, must-revalidate'
    )

    const producerPage = await fetchViaHTTP(port, '/')
    expect(producerPage.status).toBe(200)
    const $ = load(await producerPage.text())
    const chunkPath = $('script[src^="/_next/static/chunks/"]')
      .first()
      .attr('src')
    if (!chunkPath) {
      throw new Error('Expected the producer to render a hashed page chunk')
    }
    const chunk = await fetchViaHTTP(port, chunkPath)
    expect(chunk.status).toBe(200)
    expect(chunk.headers.get('cache-control')).toContain('immutable')
  }

  beforeAll(async () => {
    remotePort = await findPort()
    const remoteDir = join(next.testDir, 'remote')
    const nextBin = join(next.testDir, 'node_modules/next/dist/bin/next')
    await symlink(
      join(next.testDir, 'node_modules'),
      join(remoteDir, 'node_modules')
    )
    const provider = 'node_modules/federation-producer-fixture'
    await next.patchFile(
      `${provider}/package.json`,
      JSON.stringify({
        name: 'federation-producer-fixture',
        version: '3.4.5',
        main: 'index.js',
      })
    )
    await next.patchFile(
      `${provider}/index.js`,
      'module.exports = "package provider"'
    )
    if (isNextDev) {
      const onOutput = (message: string) => {
        remoteOutput += message
      }
      remoteServer = await launchApp(remoteDir, remotePort, {
        cwd: remoteDir,
        nextBin,
        onStdout: onOutput,
        onStderr: onOutput,
      })
    } else {
      await execa('node', [nextBin, 'build'], {
        cwd: remoteDir,
        env: {
          ...process.env,
          NEXT_TEST_MODE: undefined,
          // packages/next/types/global.d.ts narrows NODE_ENV, but the child must inherit none.
          NODE_ENV: undefined as NodeJS.ProcessEnv['NODE_ENV'],
          __NEXT_SHOW_IGNORE_LISTED: 'true',
        },
      })
      remoteServer = await nextStart(remoteDir, remotePort, {
        cwd: remoteDir,
        nextBin,
        disableAutoSkewProtection: true,
      })
    }
    const response = await fetchViaHTTP(remotePort, '/')
    if (response.status !== 200) {
      throw new Error(`Remote server returned status ${response.status}`)
    }
    const federationResponse = await fetchViaHTTP(remotePort, remoteEntryPath)
    if (federationResponse.status !== 200) {
      throw new Error(
        `Federation endpoint returned status ${federationResponse.status}`
      )
    }

    process.env.MF_REMOTE_URL = `http://localhost:${remotePort}${remoteEntryPath}`
    await next.start()
  })

  afterAll(async () => {
    await killApp(remoteServer)
    delete process.env.MF_REMOTE_URL
  })

  it('registers a shared provider from an expose-only container', async () => {
    const origin = `http://localhost:${remotePort}`
    let page!: PlaywrightPage
    await next.browser('/', {
      baseUrl: origin,
      beforePageLoad(browserPage) {
        page = browserPage
      },
    })
    await page.addScriptTag({ url: `${origin}${remoteEntryPath}` })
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
        const inferred = (await scope['inferred-provider']['3.4.5'].get())()
        const explicitVersions = Object.keys(scope['explicit-provider'])
        const localVersions = Object.keys(scope['unversioned-provider'])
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
          inferred,
          explicitVersions,
          localVersions,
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
      inferred: 'package provider',
      explicitVersions: ['2.0.0'],
      localVersions: ['0'],
      syncFactory: true,
      sameClass: true,
      classMessage: 'original CommonJS class',
      eagerAsyncError: expect.stringMatching(
        /shared provider 'producer-async-eager'.*Set eager: false/
      ),
      bindings: ['before', 'after'],
    })
  })

  it('loads a tree-shaken module exposed by another Next.js app', async () => {
    const browser = await next.browser('/')
    await retry(async () => {
      expect(await browser.elementByCss('#remote-message').text()).toBe(
        'hello from Next.js'
      )
    }, 15_000)

    if (!isNextDev) {
      const origin = `http://localhost:${remotePort}`
      const chunks: string[] = await browser.eval(() =>
        performance.getEntriesByType('resource').map((entry) => entry.name)
      )
      const remoteChunks = chunks.filter((url) =>
        url.startsWith(`${origin}/_next/static/chunks/mf/`)
      )
      expect(remoteChunks.some((url) => url.endsWith('.js'))).toBe(true)
      const sources = await Promise.all(
        [`${origin}${remoteEntryPath}`, ...remoteChunks].map(async (url) => {
          const response = await fetch(url)
          expect(response.status).toBe(200)
          return response.text()
        })
      )
      const federationOutput = sources.join('\n')
      expect(federationOutput).not.toContain(
        'MODULE_FEDERATION_UNUSED_EXPORT_SHOULD_BE_REMOVED'
      )
      expect(federationOutput).not.toContain('remote/lib/message.js')
    }
  })
  it('offers the inferred version to a webpack consumer without a local fallback', async () => {
    const outputPath = join(next.testDir, 'webpack-host-dist')
    await new Promise<void>((resolve, reject) => {
      webpack(
        {
          mode: 'development',
          context: join(next.testDir, 'webpack-host'),
          entry: './index.js',
          output: { path: outputPath, uniqueName: 'federation-webpack-host' },
          plugins: [
            new webpack.container.ModuleFederationPlugin({
              name: 'webpackHost',
              remotes: {
                nextRemote: `nextRemote@${process.env.MF_REMOTE_URL}`,
              },
              shared: {
                'inferred-provider': {
                  import: false,
                  requiredVersion: '3.4.5',
                  strictVersion: true,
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
    await writeFile(
      join(outputPath, 'index.html'),
      '<p id="webpack-message"></p><p id="webpack-provider"></p><script src="/main.js"></script>'
    )
    const port = await findPort()
    const server = await startStaticServer(outputPath, undefined, port)
    try {
      const browser = await next.browser('/', {
        baseUrl: `http://localhost:${port}`,
      })
      try {
        await retry(async () => {
          expect(await browser.elementByCss('#webpack-message').text()).toBe(
            'hello from Next.js'
          )
          expect(await browser.elementByCss('#webpack-provider').text()).toBe(
            'package provider'
          )
        }, 15_000)
      } finally {
        await browser.close()
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    }
  })

  it('loads an exposed CSS Module from the producer without changing the host chunk base', async () => {
    const browser = await next.browser('/')
    try {
      await retry(async () => {
        expect(await browser.elementByCss('#remote-styled').text()).toBe(
          'Styled by the producer'
        )
        expect(
          await browser.eval(() => {
            const styled = document.getElementById('remote-styled')
            return styled && getComputedStyle(styled).color
          })
        ).toBe('rgb(12, 34, 56)')
      }, 15_000)
      const producerAssets = `http://localhost:${remotePort}/_next/static/chunks/mf/`
      const stylesheets: string[] = await browser.eval(() =>
        Array.from(
          document.querySelectorAll<HTMLLinkElement>('link[rel=stylesheet]')
        ).map((stylesheet) => stylesheet.href)
      )
      expect(stylesheets.some((url) => url.startsWith(producerAssets))).toBe(
        true
      )
      expect(
        await browser.eval(() =>
          Reflect.has(globalThis, 'TURBOPACK_CHUNK_BASE_PATH')
        )
      ).toBe(false)
      await browser.elementByCss('#load-local').click()
      await retry(async () => {
        expect(await browser.elementByCss('#local-message').text()).toBe(
          'hello from the consumer'
        )
      }, 15_000)
    } finally {
      await browser.close()
    }
  })

  if (isNextDev) {
    it('updates an exposed module without a request to the producer page', async () => {
      await next.patchFile(
        'remote/lib/message.js',
        'export const message = "updated exposed module"',
        async () => {
          await retry(async () => {
            const browser = await next.browser('/')
            try {
              await retry(async () => {
                expect(
                  await browser.elementByCss('#remote-message').text()
                ).toBe('updated exposed module')
              }, 5000)
            } finally {
              await browser.close()
            }
          }, 30_000)
        }
      )
      await next.patchFile(
        'remote/lib/message.js',
        'export { message } from "./missing-producer-module"',
        async () => {
          await retry(() => {
            expect(remoteOutput).toContain('missing-producer-module')
          }, 15_000)
        }
      )
      await retry(async () => {
        const browser = await next.browser('/')
        try {
          await retry(async () => {
            expect(await browser.elementByCss('#remote-message').text()).toBe(
              'hello from Next.js'
            )
          }, 5000)
        } finally {
          await browser.close()
        }
      }, 30_000)
    })
  } else {
    it('revalidates only the stable container entry', async () => {
      await expectStaticCacheHeaders(remotePort)
    })

    it('revalidates the stable container entry in standalone output', async () => {
      const distDir = join(next.testDir, 'remote', '.next')
      const { relativeAppDir } = JSON.parse(
        await readFile(join(distDir, 'required-server-files.json'), 'utf8')
      )
      expect(typeof relativeAppDir).toBe('string')
      const standaloneDir = join(distDir, 'standalone', relativeAppDir)
      // Next.js does not copy static assets into standalone output by default.
      await cp(
        join(distDir, 'static'),
        join(standaloneDir, '.next', 'static'),
        {
          recursive: true,
        }
      )
      const port = await findPort()
      const server = await runNextCommandDev([], undefined, {
        cwd: standaloneDir,
        nextBin: join(standaloneDir, 'server.js'),
        nextStart: true,
        env: { PORT: String(port), HOSTNAME: '::' },
      })
      try {
        await expectStaticCacheHeaders(port)
      } finally {
        await killApp(server)
      }
    })
  }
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
