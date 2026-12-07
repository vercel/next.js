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

  // @force-gate turbopack
  it('renders an emitted dynamic sitemap without a filesystem match', async () => {
    const routed = await fetchViaHTTP(routerPort, '/sitemap/0.xml')
    expect(routed.status).toBe(200)
    expect(await routed.text()).toContain('<loc>https://example.test/0</loc>')

    const direct = await fetchViaHTTP(renderPort, '/sitemap/0.xml')
    expect(direct.status).toBe(200)
    expect(await direct.text()).toContain('<loc>https://example.test/0</loc>')
  })

  // Edge Runtime is not supported with Cache Components.
  // @force-gate webpack && !cacheComponents
  it('renders an emitted Edge handler without reclassifying the Webpack entry', async () => {
    const routed = await fetchViaHTTP(routerPort, '/edge')
    expect(routed.status).toBe(200)
    expect(await routed.text()).toBe('edge')

    const direct = await fetchViaHTTP(renderPort, '/edge')
    expect(direct.status).toBe(200)
    expect(await direct.text()).toBe('edge')
    // The emitted bundle must never become a Webpack source module.
    expect(stderr.replaceAll('\\', '/')).not.toContain(
      '/server/app/edge/route.js'
    )
  })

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
