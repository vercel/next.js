import type { ChildProcess } from 'child_process'
import { readdir, readFile } from 'fs/promises'
import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import {
  fetchViaHTTP,
  initNextServerScript,
  killApp,
  retry,
  shouldUseTurbopack,
} from 'next-test-utils'

// Uses native Turbopack source maps or Webpack's Edge compiler.
// @force-gate !wasm && (turbopack || webpack)
describe('direct dev render requests with experimental.goRoutes', () => {
  const { next } = nextTestSetup({ files: __dirname, skipStart: true })
  let child: ChildProcess | undefined
  let routerPort: number
  let renderPort: number
  let stderr = ''

  beforeAll(async () => {
    const ready = /Listening: (\d+), (\d+)/
    child = await initNextServerScript(
      join(next.testDir, 'server.cjs'),
      ready,
      {
        ...process.env,
        NODE_ENV: 'development',
        __NEXT_DEV_SERVER: '1',
        WATCHPACK_POLLING: '50',
        TURBOPACK: shouldUseTurbopack() ? '1' : undefined,
      },
      undefined,
      {
        cwd: next.testDir,
        shouldRejectOnError: true,
        onStderr(output: string) {
          stderr += output
        },
        onStdout(output: string) {
          const match = ready.exec(output)
          if (match) {
            routerPort = Number(match[1])
            renderPort = Number(match[2])
          }
        },
      }
    )
  })

  afterAll(async () => {
    if (child) await killApp(child)
  })

  it('compiles cold App and Pages routes before direct rendering', async () => {
    const appPage = await fetchViaHTTP(renderPort, '/cold-page')
    expect(appPage.status).toBe(200)
    expect(await appPage.text()).toContain('cold app page')

    const pagesPage = await fetchViaHTTP(renderPort, '/cold-pages')
    expect(pagesPage.status).toBe(200)
    expect(await pagesPage.text()).toContain('cold pages page')

    const api = await fetchViaHTTP(renderPort, '/api/cold')
    expect(api.status).toBe(200)
    expect(await api.json()).toEqual({ cold: true })
  })

  it('revalidates a cold exact handler instead of an emitted catch-all', async () => {
    await next.patchFile('revalidation.log', '')
    const catchAll = await fetchViaHTTP(routerPort, '/revalidation/other')
    expect(catchAll.status).toBe(200)
    expect(await catchAll.text()).toBe('catch-all')

    const response = await fetchViaHTTP(routerPort, '/api/revalidate')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ revalidated: true })
    // A 200 is insufficient: revalidate accepts a successful response even
    // when the wrong handler ran. Neither a direct nor a routed request has
    // compiled the exact handler before this revalidation.
    expect(await next.readFile('revalidation.log')).toBe(
      'catch-all\nspecific\n'
    )
  })

  // @force-gate turbopack
  it('renders a cold dynamic sitemap and preserves it across entrypoint updates', async () => {
    const direct = await fetchViaHTTP(renderPort, '/sitemap/0.xml')
    expect(direct.status).toBe(200)
    expect(await direct.text()).toContain('<loc>https://example.test/0</loc>')

    await next.patchFile(
      'app/unrelated/route.ts',
      `export function GET() { return new Response('unrelated') }`
    )
    try {
      await retry(async () => {
        const unrelated = await fetchViaHTTP(routerPort, '/unrelated')
        expect(unrelated.status).toBe(200)
        expect(await unrelated.text()).toBe('unrelated')
      })

      const afterUpdate = await fetchViaHTTP(renderPort, '/sitemap/0.xml')
      expect(afterUpdate.status).toBe(200)
      expect(await afterUpdate.text()).toContain(
        '<loc>https://example.test/0</loc>'
      )

      const routed = await fetchViaHTTP(routerPort, '/sitemap/0.xml')
      expect(routed.status).toBe(200)
      expect(await routed.text()).toContain('<loc>https://example.test/0</loc>')
    } finally {
      await next.deleteFile('app/unrelated')
    }
  })

  // Edge Runtime is not supported with Cache Components.
  // @force-gate webpack && !cacheComponents
  it('renders a cold Edge handler without reclassifying the Webpack entry', async () => {
    const direct = await fetchViaHTTP(renderPort, '/edge')
    expect(direct.status).toBe(200)
    expect(await direct.text()).toBe('edge')

    const routed = await fetchViaHTTP(routerPort, '/edge')
    expect(routed.status).toBe(200)
    expect(await routed.text()).toBe('edge')
    // The emitted bundle must never become a Webpack source module.
    expect(stderr.replaceAll('\\', '/')).not.toContain(
      '/server/app/edge/route.js'
    )
  })

  // A cold Go toolchain build can take several minutes on CI.
  // @force-gate turbopack
  it('serves cold and replaced Go, TS and JS handlers directly', async () => {
    const directory = 'app/(group)/direct-native/[id]'
    const pathname = '/direct-native/example'
    const go = (body: string) => `package route
import ("fmt"; "net/http")
func GET(w http.ResponseWriter, r *http.Request) {
  fmt.Fprintf(w, "${body}:%s", r.PathValue("id"))
}`
    const js = (body: string) => `export async function GET(_req, { params }) {
  return new Response('${body}:' + (await params).id)
}`
    const expectDirect = async (body: string) => {
      await retry(async () => {
        const response = await fetchViaHTTP(renderPort, pathname)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(`${body}:example`)
      }, 30_000)
    }

    try {
      await next.patchFile(`${directory}/route.go`, go('go'))
      await expectDirect('go')

      await next.deleteFile(`${directory}/route.go`)
      await next.patchFile(
        `${directory}/route.ts`,
        `export async function GET(
            _req: Request,
            { params }: { params: Promise<{ id: string }> }
          ) { return new Response('ts:' + (await params).id) }`
      )
      await expectDirect('ts')

      await next.deleteFile(`${directory}/route.ts`)
      await next.patchFile(`${directory}/route.go`, go('go-again'))
      await expectDirect('go-again')

      await next.deleteFile(`${directory}/route.go`)
      await next.patchFile(`${directory}/route.js`, js('js'))
      await expectDirect('js')

      await next.patchFile(
        `${directory}/route.js`,
        `export { GET } from './missing'`
      )
      await retry(async () => {
        expect((await fetchViaHTTP(renderPort, pathname)).status).toBe(500)
        expect((await fetchViaHTTP(routerPort, pathname)).status).toBe(500)
      })
      await next.patchFile(`${directory}/route.js`, js('repaired-js'))
      await expectDirect('repaired-js')

      await next.deleteFile(`${directory}/route.js`)
      await next.patchFile(`${directory}/route.go`, 'package route\ninvalid go')
      await retry(async () => {
        const response = await fetchViaHTTP(renderPort, pathname)
        expect(response.status).toBe(500)
      })
      await next.patchFile(`${directory}/route.go`, go('repaired'))
      await expectDirect('repaired')
    } finally {
      await next.deleteFile('app/(group)/direct-native')
    }
  }, 180_000)

  // @force-gate turbopack
  it('resolves the source map for a replacement route handler', async () => {
    const pathname = '/replacement'
    const original = 'app/replacement/route.ts'
    const replacement = 'app/replacement/route.js'
    const marker = 'replacement-js-source-map'
    await next.patchFile(
      original,
      `export function GET() { return new Response('original-ts') }`
    )

    try {
      await retry(async () => {
        const response = await fetchViaHTTP(routerPort, pathname)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('original-ts')
      }, 30_000)

      await next.deleteFile(original)
      await next.patchFile(
        replacement,
        `export function GET() { return new Response('${marker}') }`
      )
      await retry(async () => {
        const response = await fetchViaHTTP(routerPort, pathname)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(marker)
      }, 30_000)

      const chunks = join(next.testDir, next.distDir, 'server/chunks')
      let filename: string | undefined
      for (const entry of await readdir(chunks, { recursive: true })) {
        if (!entry.endsWith('.js')) continue
        const candidate = join(chunks, entry)
        if ((await readFile(candidate, 'utf8')).includes(marker)) {
          filename = candidate
          break
        }
      }
      expect(filename).toBeDefined()
      const map = await fetchViaHTTP(routerPort, '/__nextjs_source-map', {
        filename,
      })
      expect(map.status).toBe(200)
      const sourceMap = await map.json()
      expect(sourceMap).toHaveProperty('version', 3)
      expect(JSON.stringify(sourceMap)).toContain(replacement)

      const direct = await fetchViaHTTP(renderPort, pathname)
      expect(direct.status).toBe(200)
      expect(await direct.text()).toBe(marker)
    } finally {
      await next.deleteFile('app/replacement')
    }
  })
})
