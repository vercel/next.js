import type { NextInstance } from 'e2e-utils'
import { retry } from 'next-test-utils'

export function registerAppActionNavigationRedirects(
  next: NextInstance,
  isNextDeploy: boolean
) {
  describe('redirects', () => {
    it('redirects properly when route handler uses `redirect`', async () => {
      const postRequests = []
      const responseCodes = []

      const browser = await next.browser('/redirects', {
        beforePageLoad(page) {
          page.on('request', (request) => {
            const url = new URL(request.url())
            if (request.method() === 'POST') {
              postRequests.push(url.pathname)
            }
          })

          page.on('response', (response) => {
            const url = new URL(response.url())
            const status = response.status()

            if (postRequests.includes(`${url.pathname}${url.search}`)) {
              responseCodes.push(status)
            }
          })
        },
      })
      await browser.elementById('submit-api-redirect').click()
      // await check(() => browser.url(), /success=true/)
      await retry(async () => {
        expect(await browser.url()).toContain('success=true')
      })

      // verify that the POST request was only made to the route handler
      expect(postRequests).toEqual(['/redirects/api-redirect'])
      expect(responseCodes).toEqual([303])
    })

    it('redirects properly when route handler uses `permanentRedirect`', async () => {
      const postRequests = []
      const responseCodes = []

      const browser = await next.browser('/redirects', {
        beforePageLoad(page) {
          page.on('request', (request) => {
            const url = new URL(request.url())
            if (request.method() === 'POST') {
              postRequests.push(url.pathname)
            }
          })

          page.on('response', (response) => {
            const url = new URL(response.url())
            const status = response.status()

            if (postRequests.includes(`${url.pathname}${url.search}`)) {
              responseCodes.push(status)
            }
          })
        },
      })

      await browser.elementById('submit-api-redirect-permanent').click()
      await retry(async () => {
        expect(await browser.url()).toContain('success=true')
      })
      // verify that the POST request was only made to the route handler
      expect(postRequests).toEqual(['/redirects/api-redirect-permanent'])
      expect(responseCodes).toEqual([303])
    })

    it('displays searchParams correctly when redirecting with SearchParams', async () => {
      const browser = await next.browser('/redirects/action-redirect')
      await browser.refresh()
      expect(await browser.elementByCss('h2').text()).toBe('baz=')

      // redirect with search params
      await browser.elementById('redirect-with-search-params').click()

      await retry(async () => {
        expect(await browser.url()).toMatch(
          /\/redirects\/action-redirect\/redirect-target\?baz=1/
        )
      })

      // verify that the search params was set correctly
      expect(await browser.elementByCss('h2').text()).toBe('baz=1')
    })

    it('merges cookies correctly when redirecting', async () => {
      const browser = await next.browser('/redirects/action-redirect')

      // set foo and bar to be both 1, and verify
      await browser.eval(
        `document.cookie = 'bar=1; Path=/'; document.cookie = 'foo=1; Path=/';`
      )
      await browser.refresh()
      expect(await browser.elementByCss('h1').text()).toBe('foo=1; bar=1')

      // delete foo and set bar to 2, redirect
      await browser.elementById('redirect-with-cookie-mutation').click()

      await retry(async () => {
        expect(await browser.url()).toMatch(
          /\/redirects\/action-redirect\/redirect-target/
        )
      })

      // verify that the cookies were merged correctly
      expect(await browser.elementByCss('h1').text()).toBe('foo=; bar=2')
    })

    it('should not forward next-action header to a redirected RSC request', async () => {
      const browser = await next.browser('/redirects/action-redirect')

      await browser.elementById('redirect-with-search-params').click()
      await retry(async () => {
        expect(await browser.url()).toMatch(
          /\/redirects\/action-redirect\/redirect-target\?baz=1/
        )
      })
      // verify that the search params was set correctly
      expect(await browser.elementByCss('h2').text()).toBe('baz=1')

      // we should not have the next-action header in the redirected request
      expect(next.cliOutput).not.toContain(
        'Action header should not be present'
      )
    })

    it.each(['307', '308'])(
      `redirects properly when route handler redirects with a %s status code`,
      async (statusCode) => {
        const postRequests = []
        const responseCodes = []

        const browser = await next.browser('/redirects', {
          beforePageLoad(page) {
            page.on('request', (request) => {
              const url = new URL(request.url())
              if (request.method() === 'POST') {
                postRequests.push(`${url.pathname}${url.search}`)
              }
            })

            page.on('response', (response) => {
              const url = new URL(response.url())
              const status = response.status()

              if (postRequests.includes(`${url.pathname}${url.search}`)) {
                responseCodes.push(status)
              }
            })
          },
        })

        await browser.elementById(`submit-api-redirect-${statusCode}`).click()
        await retry(async () => {
          expect(await browser.url()).toContain('success=true')
        })
        expect(await browser.elementById('redirect-page')).toBeTruthy()

        // since a 307/308 status code follows the redirect, the POST request should be made to both the route handler and the redirect target
        expect(postRequests).toEqual([
          `/redirects/api-redirect-${statusCode}`,
          `/redirects?success=true`,
        ])

        expect(responseCodes).toEqual([Number(statusCode), 200])
      }
    )
  })

  describe('action discarding', () => {
    // TODO: Investigate flaky behavior when deployed
    if (!isNextDeploy) {
      it('should not trigger a refresh for a server action that gets discarded due to a navigation (without revalidation)', async () => {
        let resolveActionResponse!: () => void
        const actionResponsePromise = new Promise<void>((resolve) => {
          resolveActionResponse = resolve
        })
        let browser = await next.browser('/action-discarding', {
          beforePageLoad(page) {
            page.on('response', (res) => {
              if (
                res.request().method() === 'POST' &&
                new URL(res.url()).pathname === '/action-discarding'
              ) {
                resolveActionResponse()
              }
            })
          },
        })
        await browser.waitForIdleNetwork()
        const initialRandomNumber = await browser
          .elementByCss('#cached-random')
          .text()

        await browser.elementByCss('#slow-action').click()

        // navigate to destination
        await browser.elementByCss('#navigate-destination').click()

        // wait for the 2s action response to finish and network to settle
        await actionResponsePromise
        await browser.waitForIdleNetwork()

        await retry(async () => {
          const newRandomNumber = await browser
            .elementByCss('#cached-random')
            .text()

          expect(newRandomNumber).toBe(initialRandomNumber)
        })
      })
    }

    it('should trigger a refresh for a server action that gets discarded due to a navigation (with revalidation)', async () => {
      let browser = await next.browser('/action-discarding')
      await browser.waitForIdleNetwork()
      const initialRandomNumber = await browser
        .elementByCss('#cached-random')
        .text()

      await browser.elementByCss('#slow-action-revalidate').click()

      // navigate to destination
      await browser.elementByCss('#navigate-destination').click()

      await retry(async () => {
        const newRandomNumber = await browser
          .elementByCss('#cached-random')
          .text()

        expect(newRandomNumber).not.toBe(initialRandomNumber)
      }, 10_000)
    })
  })
}
