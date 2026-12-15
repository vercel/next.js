import { nextTestSetup } from 'e2e-utils'
import { createProxyServer } from 'next/experimental/testmode/proxy'

// @force-gate !deploy
describe('testmode with a Node.js proxy', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  let proxyServer: Awaited<ReturnType<typeof createProxyServer>>
  let count: number

  beforeEach(async () => {
    count = 0
    proxyServer = await createProxyServer({
      onFetch: async (_testData, request) => {
        if (request.url === 'https://example.com/count') {
          count++
          return new Response(String(count))
        }
        return undefined
      },
    })
  })

  afterEach(() => {
    proxyServer.close()
  })

  it('should send each fetch with its own signal to the test proxy', async () => {
    const headers = {
      'Next-Test-Proxy-Port': String(proxyServer.port),
      'Next-Test-Data': 'test1',
    }

    // Render a page that the proxy doesn't match first, so `fetch` is already
    // patched when the proxy runs for the first time.
    expect(
      await next.render('/without-proxy', undefined, { headers })
    ).toContain('without proxy')

    const $ = await next.render$('/', undefined, { headers })
    expect($('#result').text()).toBe('first=1 second=2')
    expect(count).toBe(2)
  })
})
