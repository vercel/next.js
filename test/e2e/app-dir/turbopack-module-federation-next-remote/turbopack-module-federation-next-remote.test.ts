import { symlink } from 'fs/promises'
import { join } from 'path'
import execa from 'execa'
import type { ChildProcess } from 'child_process'
import type { Page as PlaywrightPage } from 'playwright'
import { isNextDeploy, nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  findPort,
  killApp,
  launchApp,
  nextStart,
  retry,
} from 'next-test-utils'

const remoteEntryPath = '/_next/static/nested/nextRemote.js'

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
  let remotePort: number

  beforeAll(async () => {
    remotePort = await findPort()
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
        type Provider = { get(): Promise<() => { message: string }> }
        type ShareScope = Record<string, Record<string, Provider>>
        const scope: ShareScope = {}
        const container: { init(scope: ShareScope): void | Promise<void> } =
          Reflect.get(globalThis, 'nextRemote')
        await container.init(scope)
        const factory = await scope['producer-share']['1.0.0'].get()
        return factory().message
      })
    ).toBe('shared by the expose-only producer')
  })

  it('loads a tree-shaken module exposed by another Next.js app', async () => {
    const browser = await next.browser('/')
    await retry(async () => {
      expect(await browser.elementByCss('#remote-message').text()).toBe(
        'hello from Next.js'
      )
    }, 15_000)

    const entry = await fetchViaHTTP(remotePort, remoteEntryPath).then(
      (response) => response.text()
    )
    if (!isNextDev) {
      expect(entry).not.toContain(
        'MODULE_FEDERATION_UNUSED_EXPORT_SHOULD_BE_REMOVED'
      )
      expect(entry).not.toContain('remote/lib/message.js')
    }
  })
})
