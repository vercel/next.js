import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Request, Response } from 'playwright'

describe('app dir - basepath', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    dependencies: {
      sass: 'latest',
    },
  })

  it('should successfully hard navigate from pages -> app', async () => {
    const browser = await next.browser('/base/pages-path')
    await browser.elementByCss('#to-another').click()
    // Hard nav from pages -> app triggers on-demand compilation in dev; allow extra time
    await browser.waitForElementByCss('#page-2', 30000)
  })

  it('should support `basePath`', async () => {
    const html = await next.render('/base')
    expect(html).toContain('<h1>Test Page</h1>')
  })

  it('should support Link with basePath prefixed', async () => {
    const browser = await next.browser('/base')
    expect(
      await browser
        .elementByCss('a[href="/base/another"]')
        .click()
        .waitForElementByCss('#page-2')
        .text()
    ).toBe(`Page 2`)
  })

  it.each([
    ['nodejs', '/api/next-url'],
    ['edge', '/api/next-url-edge'],
  ])(
    'should include basePath in request.nextUrl in route handlers (%s runtime)',
    async (_runtime, pathname) => {
      const res = await next.fetch(`/base${pathname}?foo=bar`)
      expect(res.status).toBe(200)
      const data = await res.json()
      expect(data.basePath).toBe('/base')
      expect(data.pathname).toBe(pathname)
      expect(new URL(data.href).pathname).toBe(`/base${pathname}`)
      expect(new URL(data.url).pathname).toBe(`/base${pathname}`)
      expect(new URL(data.url).search).toBe('?foo=bar')
    }
  )

  it('should keep basePath when redirecting from a cloned nextUrl in route handlers', async () => {
    const res = await next.fetch('/base/api/next-url-redirect', {
      redirect: 'manual',
    })
    expect(res.status).toBe(307)
    expect(new URL(res.headers.get('location')).pathname).toBe('/base/another')
  })

  it('should prefix segment metadata og image with basePath and pathname', async () => {
    const $ = await next.render$('/base/metadata')
    const ogImageHref = $('meta[property="og:image"]').attr('content')
    expect(ogImageHref).toContain('/base/metadata/opengraph-image.png')
  })

  it('should prefix manifest with basePath', async () => {
    const $ = await next.render$('/base/metadata')
    const manifestHref = $('link[rel="manifest"]').attr('href')
    expect(manifestHref).toContain('/base/manifest.webmanifest')
  })

  it('should prefix redirect() with basePath', async () => {
    const browser = await next.browser('/base/redirect')
    await retry(async () => {
      expect(await browser.url()).toBe(`${next.url}/base/another`)
    })
  })

  it('should render usePathname without the basePath', async () => {
    const pathnames = ['/use-pathname', '/use-pathname-another']
    const validatorPromises = pathnames.map(async (pathname) => {
      const $ = await next.render$('/base' + pathname)
      expect($('#pathname').data('pathname')).toBe(pathname)
    })
    await Promise.all(validatorPromises)
  })

  it('should handle redirect in dynamic in suspense boundary routes with basePath', async () => {
    const browser = await next.browser('/base/dynamic/source')
    await retry(async () => {
      // Check content is loaded first to avoid flakiness
      expect(await browser.elementByCss('p').text()).toBe(`id:dest`)
      expect(await browser.url()).toBe(`${next.url}/base/dynamic/dest`)
    })
  })

  it.each(['/base/refresh', '/base/refresh?foo=bar'])(
    `should only make a single RSC call to the current page (%s)`,
    async (path) => {
      let rscRequests = []
      const browser = await next.browser(path, {
        beforePageLoad(page) {
          page.on('request', (request) => {
            const headers = request.headers()
            if (
              headers['rsc'] === '1' &&
              // Prefetches also include `rsc`
              headers['next-router-prefetch'] !== '1'
            ) {
              rscRequests.push(request.url())
            }
          })
        },
      })

      await browser.elementByCss('button').click()
      await browser.waitForIdleNetwork()
      await retry(async () => {
        expect(rscRequests).toEqual([
          expect.stringContaining(`${next.url}${path}`),
        ])
      })
    }
  )

  it.each([
    { redirectType: 'relative', buttonId: 'redirect-relative' },
    { redirectType: 'absolute', buttonId: 'redirect-absolute-internal' },
  ])(
    `should properly stream an internal server action redirect() with a $redirectType URL`,
    async ({ buttonId }) => {
      const initialPagePath = '/base/client'
      const destinationPagePath = '/base/another'

      const requests: Request[] = []
      const responses: Response[] = []

      const browser = await next.browser(initialPagePath)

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

      await browser.elementById(buttonId).click()
      await retry(async () =>
        expect(await browser.url()).toContain('/base/another')
      )

      expect(await browser.waitForElementByCss('#page-2').text()).toBe(`Page 2`)

      // This verifies the redirect & server response happens in a single roundtrip,
      // if the redirect resource was static. In development, these responses are always
      // dynamically generated, so we only expect a single request for build/deploy.
      // TODO(client-segment-cache): re-enable when this optimization is added back
      if (!isNextDev && !process.env.__NEXT_CACHE_COMPONENTS) {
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

  it('should redirect externally when encountering absolute URLs on the same host outside the basePath', async () => {
    const initialPagePath = '/base/client'
    const destinationPagePath = '/outsideBasePath'

    const requests: Request[] = []

    const browser = await next.browser(initialPagePath)

    browser.on('request', (req) => {
      const url = req.url()

      if (!url.includes('_next')) {
        requests.push(req)
      }
    })

    await browser.elementById('redirect-absolute-external').click()

    // `/outsideBasePath` is proxied to a third-party host, so the URL only
    // commits once that host responds, which can take longer than a `retry()`
    // cycle in CI. Wait for the browser to issue the document request instead,
    // which only depends on Next.js.
    //
    // We expect to see two requests, first a POST invoking the server
    // action. And second a GET request resolving the redirect.
    await retry(async () => {
      expect(requests.map((req) => [req.method(), req.url()])).toEqual([
        ['POST', `${next.url}${initialPagePath}`],
        ['GET', `${next.url}${destinationPagePath}`],
      ])
    })

    const [firstRequest, secondRequest] = requests

    const firstResponse = await firstRequest.response()
    expect(firstResponse.status()).toEqual(200)
    const headers = await firstResponse.allHeaders()
    expect(headers['x-action-redirect']).toBeDefined()
    expect(headers.location).toBeUndefined()

    // Since this is an external request to a resource outside of NextJS
    // we expect to see a separate request resolving the external URL.
    const secondResponse = await secondRequest.response()
    expect(secondResponse.status()).toEqual(200)
    await retry(async () => {
      expect(await browser.url()).toBe(`${next.url}${destinationPagePath}`)
    })
  })
})
