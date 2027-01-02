import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('next experimental-check requests', () => {
  const api = createServer((req, res) => {
    setTimeout(() => res.end('{}'), 50)
  })
  let apiUrl = ''

  beforeAll(async () => {
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
    apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
  })
  afterAll(() => new Promise((resolve) => api.close(resolve)))

  const { next } = nextTestSetup({
    skipStart: true,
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
      'app/orders/page.tsx': `
        const api = process.env.TEST_API
        export default async function Page() {
          await fetch(api + '/session', { cache: 'no-store' })
          await Promise.all([
            fetch(api + '/orders', { cache: 'no-store' }),
            fetch(api + '/rooms', { cache: 'force-cache' }),
          ])
          return <p>orders</p>
        }
      `,
    },
    nextConfig: { experimental: { requestInsights: true } },
  })

  beforeAll(async () => {
    next.env = { ...next.env, TEST_API: apiUrl }
    await next.start()
    await next.fetch('/')
    await retry(async () => {
      expect(await next.hasFile('.next/dev/lock')).toBe(true)
    })
  })

  it('says when a page fetches nothing', async () => {
    const { code, cliOutput } = await next.runCommand([
      'experimental-check',
      'requests',
      '/',
    ])

    expect(code).toBe(0)
    expect(cliOutput).toContain(
      'No `fetch` call was recorded while the page rendered.'
    )
  })

  it('says what a page fetches, in which order, and what a second visit fetches again', async () => {
    const { code, cliOutput } = await next.runCommand([
      'experimental-check',
      'requests',
      '/orders',
    ])

    expect(code).toBe(0)
    expect(cliOutput).toMatch(
      /requests +3 fetches while it rendered, \d+\S* m?s\. A second visit makes 2 of them again\./
    )
    expect(cliOutput).toMatch(
      new RegExp(`GET ${apiUrl}/session, made again on the second visit\n`)
    )
    expect(cliOutput).toMatch(
      new RegExp(
        `GET ${apiUrl}/orders, made again on the second visit, started after .* answered`
      )
    )
    expect(cliOutput).toMatch(
      new RegExp(`GET ${apiUrl}/rooms, read from the cache, started after`)
    )

    // Only when named, to keep the default output short.
    const all = await next.runCommand([
      'experimental-check',
      '/orders',
      '--json',
    ])
    const everything = JSON.parse(all.stdout)
    expect(everything).not.toHaveProperty('requestsRecorded')
    expect(everything.routes[0]).not.toHaveProperty('requests')

    const json = await next.runCommand([
      'experimental-check',
      'requests',
      '/orders',
      '--json',
    ])
    const result = JSON.parse(json.stdout)
    expect(result).toMatchObject({ ok: true, requestsRecorded: true })
    const { fetches, requestId } = result.routes[0].requests
    expect(fetches[0]).toMatchObject({
      method: 'GET',
      url: `${apiUrl}/session`,
      status: 200,
      again: true,
    })

    const details = await next.runCommand([
      'experimental-request-insights',
      'get',
      // An id can start with a dash.
      '--',
      requestId,
    ])
    expect(details.code).toBe(0)
    expect(details.stdout).toContain(`${apiUrl}/orders`)
  })
})

describe('next experimental-check requests without Request Insights', () => {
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
    },
  })

  it('says how to record requests', async () => {
    const { cliOutput } = await next.runCommand([
      'experimental-check',
      'requests',
      '/',
    ])
    expect(cliOutput).toContain(
      'Requests are not recorded. Set experimental.requestInsights in next.config'
    )
  })
})
