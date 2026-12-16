import { setupAppActionTest } from '../app-action-test-setup'
import { retry } from 'next-test-utils'
import type { Request, Response } from 'playwright'

const GENERIC_RSC_ERROR =
  'Error: Minified React error #441; visit https://react.dev/errors/441 for the full message or use the non-minified dev environment for full errors and additional helpful warnings.'

// increment to trigger deploy tests: v1
describe('app-dir action handling', () => {
  const { next, isNextDev } = setupAppActionTest()

  it('should support next/dynamic with ssr: false', async () => {
    const browser = await next.browser('/dynamic-csr')

    await retry(async () => {
      expect(await browser.elementByCss('button').text()).toBe('0')
    })

    await browser.elementByCss('button').click()

    await retry(async () => {
      expect(await browser.elementByCss('button').text()).toBe('1')
    })
  })

  it('should support next/dynamic with ssr: false (edge)', async () => {
    const browser = await next.browser('/dynamic-csr/edge')

    await retry(async () => {
      expect(await browser.elementByCss('button').text()).toBe('0')
    })

    await browser.elementByCss('button').click()

    await retry(async () => {
      expect(await browser.elementByCss('button').text()).toBe('1')
    })
  })

  it.each(['node', 'edge'])(
    'should forward action request to a worker that contains the action handler (%s)',
    async (runtime) => {
      const cliOutputIndex = next.cliOutput.length
      const browser = await next.browser(`/delayed-action/${runtime}`)

      // confirm there's no data yet
      expect(await browser.elementById('delayed-action-result').text()).toBe(
        '<null>'
      )

      // Trigger the delayed action. This will sleep for a few seconds before dispatching the server action handler
      await browser.elementById('run-action').click()

      // navigate away from the page
      await browser
        .elementByCss(`[href='/delayed-action/${runtime}/other']`)
        .click()

      await browser.waitForElementByCss('#other-page')

      await retry(async () => {
        expect(
          await browser.elementById('delayed-action-result').text()
        ).toMatch(
          // matches a Math.random() string
          /0\.\d+/
        )
      })

      // make sure that we still are rendering other-page content
      expect(await browser.hasElementByCssSelector('#other-page')).toBe(true)

      // make sure we didn't get any errors in the console
      expect(next.cliOutput.slice(cliOutputIndex)).not.toContain(
        'Failed to find Server Action'
      )
    }
  )

  it.each(['node', 'edge'])(
    'should not error when a forwarded action triggers a redirect (%s)',
    async (runtime) => {
      let redirectResponseCode
      const browser = await next.browser(`/delayed-action/${runtime}`, {
        beforePageLoad(page) {
          page.on('response', async (res) => {
            const headers = await res.allHeaders().catch(() => ({}))
            if (headers['x-action-redirect']) {
              redirectResponseCode = res.status()
            }
          })
        },
      })

      // Trigger the delayed action. This will sleep for a few seconds before dispatching the server action handler
      await browser.elementById('run-action-redirect').click()

      // navigate away from the page
      await browser
        .elementByCss(`[href='/delayed-action/${runtime}/other']`)
        .click()
        .waitForElementByCss('#other-page')

      // confirm a successful response code on the redirected action
      await retry(async () => {
        expect(redirectResponseCode).toBe(200)
      })

      // confirm that the redirect was handled
      await browser.waitForElementByCss('#run-action-redirect')
    }
  )

  describe('Edge SSR', () => {
    it('should handle basic actions correctly', async () => {
      const browser = await next.browser('/server/edge')

      const cnt = await browser.elementById('count').text()
      expect(cnt).toBe('0')

      await browser.elementByCss('#inc').click()
      await retry(async () => {
        expect(await browser.elementById('count').text()).toBe('1')
      })

      await browser.elementByCss('#inc').click()
      await retry(async () => {
        expect(await browser.elementById('count').text()).toBe('2')
      })
      await browser.elementByCss('#double').click()
      await retry(async () => {
        expect(await browser.elementById('count').text()).toBe('4')
      })
      await browser.elementByCss('#dec').click()
      await retry(async () => {
        expect(await browser.elementById('count').text()).toBe('3')
      })
    })

    it('should return error response for hoc auth wrappers in edge runtime', async () => {
      const browser = await next.browser('/header/edge')
      await await browser.eval(`document.cookie = 'edge-auth=0'`)

      await browser.elementByCss('#authed').click()

      await retry(async () => {
        const text = await browser.elementByCss('h1').text()
        if (isNextDev) {
          expect(text).toBe('Error: Unauthorized request')
        } else {
          expect(text).toBe(GENERIC_RSC_ERROR)
        }
      })

      await browser.eval(`document.cookie = 'edge-auth=1'`)

      await browser.elementByCss('#authed').click()

      await retry(async () => {
        expect(await browser.elementByCss('h1').text()).toBe(
          'Prefix: HELLO, WORLD'
        )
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

        expect(await browser.waitForElementByCss('#redirected').text()).toBe(
          'redirected'
        )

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

    it('should allow cookie and header async storages', async () => {
      const browser = await next.browser('/client/edge')

      const currentTestCookie = await browser.eval(
        `document.cookie.match(/test-cookie=(\\d+)/)?.[1]`
      )

      await browser.elementByCss('#get-headers').click()

      await retry(async () => {
        const newTestCookie = await browser.eval(
          `document.cookie.match(/test-cookie=(\\d+)/)?.[1]`
        )
        expect(newTestCookie).not.toBe(currentTestCookie)
      })
    })

    it('should handle unicode search params', async () => {
      const browser = await next.browser('/server?name=名')

      const cnt = await browser.elementById('count').text()
      expect(cnt).toBe('0')

      await browser.elementByCss('#inc').click()
      await retry(async () => {
        expect(await browser.elementById('count').text()).toBe('1')
      })
    })
  })

  describe('request body decoding', () => {
    it.each(['node', 'edge'])(
      'should correctly decode multi-byte characters in the request body (%s)',
      async (runtime) => {
        const browser = await next.browser(`/decode-req-body/${runtime}`)

        await browser.elementByCss('button').click()
        const result = await browser.elementByCss('p').text()

        expect(result).toEqual(
          'Server responded with 100000 あ characters and 0 � characters.'
        )
      }
    )
  })
})
