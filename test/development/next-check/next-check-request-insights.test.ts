import { nextTestSetup } from 'e2e-utils'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { retry } from 'next-test-utils'

describe('next check Request Insights slow-request warnings', () => {
  let apiServer: ReturnType<typeof createServer>
  let apiUrl = ''

  beforeAll(async () => {
    apiServer = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/slow') {
        setTimeout(() => {
          res.end(JSON.stringify({ label: 'slow-report' }))
        }, 1200)
        return
      }
      res.end(JSON.stringify({ label: 'fast-report' }))
    })
    await new Promise<void>((resolve) => {
      apiServer.listen(0, '127.0.0.1', () => resolve())
    })
    const { port } = apiServer.address() as AddressInfo
    apiUrl = `http://127.0.0.1:${port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      apiServer?.close((error) => (error ? reject(error) : resolve()))
    })
  })

  const { next } = nextTestSetup({
    files: {
      'app/layout.tsx': `
        export default function Layout({ children }) {
          return <html><body>{children}</body></html>
        }
      `,
      'app/page.tsx': `
        export default function Page() {
          return <p>home</p>
        }
      `,
      'app/fast/page.tsx': `
        export default async function Page({ searchParams }) {
          const { api } = await searchParams
          const res = await fetch(api + '/fast', { cache: 'no-store' })
          const data = await res.json()
          return <p>{data.label}</p>
        }
      `,
      'app/slow/page.tsx': `
        export default async function Page({ searchParams }) {
          const { api } = await searchParams
          const res = await fetch(api + '/slow', { cache: 'no-store' })
          const data = await res.json()
          return <p>{data.label}</p>
        }
      `,
    },
    nextConfig: {
      experimental: {
        requestInsights: true,
      },
    },
  })

  beforeAll(async () => {
    await next.fetch('/')
    await retry(async () => {
      expect(await next.hasFile('.next/dev/lock')).toBe(true)
    })
  })

  it('stays silent on fast routes, including a cold compile', async () => {
    const query = `/fast?api=${encodeURIComponent(apiUrl)}`
    const result = await next.runCommand([
      'check',
      'route',
      query,
      '--no-browser',
    ])

    expect(result.code).toBe(0)
    expect(result.cliOutput).not.toContain('Slow server request')

    const json = await next.runCommand([
      'check',
      'route',
      query,
      '--no-browser',
      '--json',
    ])
    expect(json.code).toBe(0)
    const parsed = JSON.parse(json.stdout)
    expect(parsed.ok).toBe(true)
    expect(parsed.routes[0].slowRequest).toBeUndefined()
  })

  it('warns without failing on slow routes and prints a working get command', async () => {
    const query = `/slow?api=${encodeURIComponent(apiUrl)}`
    const result = await next.runCommand([
      'check',
      'route',
      query,
      '--no-browser',
      '--url',
      next.url,
    ])

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain('Slow server request (')
    const match = result.cliOutput.match(
      /run next experimental-request-insights get (\S+) --url (\S+)/
    )
    expect(match).not.toBeNull()

    const [, requestIdPrefix, devUrl] = match!
    const inspect = await next.runCommand([
      'experimental-request-insights',
      'get',
      requestIdPrefix,
      '--url',
      devUrl,
    ])
    expect(inspect.code).toBe(0)
    expect(inspect.stdout).toContain(`${apiUrl}/slow`)

    const json = await next.runCommand([
      'check',
      'route',
      query,
      '--no-browser',
      '--json',
    ])
    expect(json.code).toBe(0)
    const parsed = JSON.parse(json.stdout)
    expect(parsed.ok).toBe(true)
    expect(parsed.routes[0].slowRequest).toEqual(
      expect.objectContaining({
        requestId: expect.any(String),
        durationMs: expect.any(Number),
      })
    )
    expect(parsed.routes[0].slowRequest.durationMs).toBeGreaterThan(1000)
  })

  it('omits a live get command when next check started a temporary dev server', async () => {
    await next.stop()
    try {
      const query = `/slow?api=${encodeURIComponent(apiUrl)}`
      const result = await next.runCommand([
        'check',
        'route',
        query,
        '--no-browser',
      ])

      expect(result.code).toBe(0)
      expect(result.cliOutput).toContain('Slow server request (')
      expect(result.cliOutput).toContain(
        'Start next dev to inspect the full trace with next experimental-request-insights.'
      )
      expect(result.cliOutput).not.toContain(
        'run next experimental-request-insights get'
      )
    } finally {
      await next.start()
    }
  })
})
