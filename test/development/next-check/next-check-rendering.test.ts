import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'

describe('next experimental-check rendering', () => {
  const { next } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
    env: { __NEXT_PARTIAL_PREFETCHING: 'false' },
  })

  beforeAll(async () => {
    await next.fetch('/')
    await retry(async () => {
      expect(await next.hasFile('.next/dev/lock')).toBe(true)
    })
  })

  it('says how each page rendered, as the route table of next build would', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'rendering',
      '/',
      '/streaming',
      '/throws',
      '/blocking-allowed',
      '/by-proxy/blog/hello',
      '--json',
    ])

    expect(JSON.parse(result.stdout).routes).toMatchObject([
      // The whole page is in the static shell.
      { route: '/', rendering: 'static' },
      // A static shell, and content behind Suspense that streams in.
      { route: '/streaming', rendering: 'partial-prerender' },
      // A page that threw did not render: nothing is said about it.
      { route: '/throws', status: 500 },
      // No static shell at all, which the page allows with `instant = false`.
      { route: '/blocking-allowed', rendering: 'dynamic' },
      // The proxy answers the path with another one's page.
      {
        route: '/by-proxy/blog/hello',
        servedBy: '/blog/[slug]',
        rendering: 'static',
      },
    ])
    expect(JSON.parse(result.stdout).routes[2].rendering).toBeUndefined()
  })

  it('prints the names of the route table', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'rendering',
      '/streaming',
    ])
    expect(result.cliOutput).toMatch(
      /^\/streaming {2}200 {2}◐ Partial Prerender {2}OK$/m
    )
  })

  it('says how a page rendered before the browser loaded it', async () => {
    const result = await next.runCommand(
      ['experimental-check', '/', '/blog/hello', '/streaming', '--json'],
      { env: { CHROME_PATH: require('playwright').chromium.executablePath() } }
    )
    const { browser, routes } = JSON.parse(result.stdout)
    expect(browser).toBe('checked')
    expect(routes).toMatchObject([
      { route: '/', rendering: 'static', layout: [] },
      { route: '/blog/hello', rendering: 'static', layout: [] },
      { route: '/streaming', rendering: 'partial-prerender' },
    ])
  }, 240_000)
})
