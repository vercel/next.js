import type { setupAppActionTest } from './app-action-test-setup'
import { retry } from 'next-test-utils'
import type { Request, Response } from 'playwright'

export function registerClientFetchTests({
  next,
  isNextDev,
}: ReturnType<typeof setupAppActionTest>) {
  it('should handle a fetch action initiated from a static page', async () => {
    const browser = await next.browser('/client-static')
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('0')
    })
    await browser.elementByCss('#increment').click()
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('1')
    })
    await browser.elementByCss('#increment').click()
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('2')
    })
  })

  it.each(['relative', 'absolute'])(
    `should handle calls to redirect() with a %s URL in a single pass`,
    async (redirectType) => {
      const initialPagePath = '/client/redirects'
      const destinationPagePath = '/redirect-target'

      const browser = await next.browser(initialPagePath)

      const requests: Request[] = []
      const responses: Response[] = []

      browser.on('request', (req) => {
        const url = req.url()

        if (
          url.includes(initialPagePath) ||
          url.includes(destinationPagePath)
        ) {
          requests.push(req)
        }
      })

      browser.on('response', (res) => {
        const url = res.url()

        if (
          url.includes(initialPagePath) ||
          url.includes(destinationPagePath)
        ) {
          responses.push(res)
        }
      })

      await browser.elementById(`redirect-${redirectType}`).click()
      await retry(async () => {
        expect(await browser.url()).toBe(`${next.url}${destinationPagePath}`)
      })

      // This verifies the redirect & server response happens in a single roundtrip,
      // if the redirect resource was static. In development, these responses are always
      // dynamically generated, so we only expect a single request for build/deploy.
      if (!isNextDev) {
        expect(requests).toHaveLength(1)
        expect(responses).toHaveLength(1)
      }

      const request = requests[0]
      const response = responses[0]

      expect(request.url()).toEqual(`${next.url}${initialPagePath}`)
      expect(request.method()).toEqual('POST')
      expect(response.status()).toEqual(200)

      const headers = await response.allHeaders()
      expect(headers['x-action-redirect']).toBeDefined()
      expect(headers.location).toBeUndefined()
      expect(headers['content-type']).toContain('text/x-component')
    }
  )

  it('should handle calls to redirect() with external URLs', async () => {
    const browser = await next.browser('/client/redirects')

    await browser.elementByCss('#redirect-external').click()

    await retry(async () => {
      expect(await browser.url()).toBe(
        'https://next-data-api-endpoint.vercel.app/api/random?page'
      )
    })
  })

  it('should handle redirects to routes that provide an invalid RSC response', async () => {
    let mpaTriggered = false
    const browser = await next.browser('/client', {
      beforePageLoad(page) {
        page.on('framenavigated', () => {
          mpaTriggered = true
        })
      },
    })

    await browser.elementByCss('#redirect-pages').click()

    await retry(async () => {
      expect(await browser.elementByCss('body').text()).toContain(
        'Hello from a pages route'
      )
      expect(await browser.url()).toBe(`${next.url}/pages-dir`)
      expect(mpaTriggered).toBe(true)
    }, 10_000)
  })
}
