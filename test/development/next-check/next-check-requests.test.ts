import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('next check requests', () => {
  const api = createServer((req, res) => {
    setTimeout(() => res.end('{}'), req.url === '/slow' ? 1200 : 0)
  })
  let apiUrl = ''

  beforeAll(async () => {
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
    apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
  })
  afterAll(() => new Promise((resolve) => api.close(resolve)))

  const { next } = nextTestSetup({
    files: {
      'app/layout.tsx': `
        export default function Layout({ children }) {
          return <html><body>{children}</body></html>
        }
      `,
      'app/page.tsx': `
        export default async function Page({ searchParams }) {
          const { api } = await searchParams
          if (api) await fetch(api, { cache: 'no-store' })
          return <p>home</p>
        }
      `,
    },
    nextConfig: { experimental: { requestInsights: true } },
  })

  beforeAll(async () => {
    await next.fetch('/')
    await retry(async () => {
      expect(await next.hasFile('.next/dev/lock')).toBe(true)
    })
  })

  const check = (path: string, ...args: string[]) =>
    next.runCommand([
      'check',
      'requests',
      `/?api=${encodeURIComponent(apiUrl + path)}`,
      ...args,
    ])

  it('says so when the server answers in time', async () => {
    const { code, cliOutput } = await check('/fast')

    expect(code).toBe(0)
    expect(cliOutput).toContain('requests   answered in under a second')
  })

  it('names the fetch a slow request waited for, without failing', async () => {
    const { code, cliOutput } = await check('/slow')

    expect(code).toBe(0)
    expect(cliOutput).toMatch(/requests {3}the server took 1\.\d+ s/)
    expect(cliOutput).toContain(`GET ${apiUrl}/slow`)

    const id = /experimental-request-insights get (\S+)/.exec(cliOutput)![1]
    const details = await next.runCommand([
      'experimental-request-insights',
      'get',
      id,
    ])
    expect(details.code).toBe(0)
    expect(details.stdout).toContain(`${apiUrl}/slow`)

    const json = await check('/slow', '--json')
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: true,
      requestsRecorded: true,
      routes: [
        {
          slowRequest: {
            requestId: expect.any(String),
            durationMs: expect.any(Number),
            fetches: [{ method: 'GET', url: `${apiUrl}/slow` }],
          },
        },
      ],
    })
  })
})
