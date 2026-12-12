import { setupAppActionTest } from '../app-action-test-setup'
import { retry } from 'next-test-utils'
import type { Request, Response } from 'playwright'

// increment to trigger deploy tests: v1
describe('app-dir action handling', () => {
  const { next, isNextDev } = setupAppActionTest()

  it('should trigger a refresh for a server action that also dispatches a navigation event', async () => {
    let browser = await next.browser('/revalidate')
    let initialJustPutit = await browser.elementById('justputit').text()

    // this triggers a revalidate + redirect in a client component
    await browser.elementById('redirect-revalidate-client').click()
    await retry(async () => {
      expect(await browser.url()).toBe(`${next.url}/revalidate?foo=bar`)

      const newJustPutIt = await browser.elementById('justputit').text()
      expect(newJustPutIt).not.toBe(initialJustPutit)
    })

    // this triggers a revalidate + redirect in a server component
    browser = await next.browser('/revalidate')
    initialJustPutit = await browser.elementById('justputit').text()
    await browser.elementById('redirect-revalidate').click()
    await retry(async () => {
      const newJustPutIt = await browser.elementById('justputit').text()
      expect(newJustPutIt).not.toBe(initialJustPutIt)

      expect(await browser.url()).toBe(`${next.url}/revalidate?foo=bar`)
    })
  })

  describe('fetch actions', () => {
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

    it('should handle revalidatePath', async () => {
      const browser = await next.browser('/revalidate')
      const randomNumber = await browser.elementByCss('#random-number').text()
      const justPutIt = await browser.elementByCss('#justputit').text()
      const thankYouNext = await browser.elementByCss('#thankyounext').text()

      await browser.elementByCss('#revalidate-path').click()

      await retry(async () => {
        const newRandomNumber = await browser
          .elementByCss('#random-number')
          .text()
        const newJustPutIt = await browser.elementByCss('#justputit').text()
        const newThankYouNext = await browser
          .elementByCss('#thankyounext')
          .text()

        expect(newRandomNumber).not.toBe(randomNumber)
        expect(newJustPutIt).not.toBe(justPutIt)
        expect(newThankYouNext).not.toBe(thankYouNext)
      })
    })

    it('should handle revalidateTag', async () => {
      const browser = await next.browser('/revalidate')
      const randomNumber = await browser.elementByCss('#random-number').text()
      const justPutIt = await browser.elementByCss('#justputit').text()
      const thankYouNext = await browser.elementByCss('#thankyounext').text()

      await browser.elementByCss('#revalidate-justputit').click()

      await retry(async () => {
        const newRandomNumber = await browser
          .elementByCss('#random-number')
          .text()
        const newJustPutIt = await browser.elementByCss('#justputit').text()
        const newThankYouNext = await browser
          .elementByCss('#thankyounext')
          .text()

        expect(newRandomNumber).not.toBe(randomNumber)
        expect(newJustPutIt).not.toBe(justPutIt)
        expect(newThankYouNext).toBe(thankYouNext)
      })
    })

    // TODO: investigate flakey behavior with revalidate
    it.skip('should handle revalidateTag + redirect', async () => {
      const browser = await next.browser('/revalidate')
      const randomNumber = await browser.elementByCss('#random-number').text()
      const justPutIt = await browser.elementByCss('#justputit').text()
      const thankYouNext = await browser.elementByCss('#thankyounext').text()

      await browser.elementByCss('#revalidate-path-redirect').click()

      await retry(async () => {
        const newRandomNumber = await browser
          .elementByCss('#random-number')
          .text()
        const newJustPutIt = await browser.elementByCss('#justputit').text()
        const newThankYouNext = await browser
          .elementByCss('#thankyounext')
          .text()

        expect(newRandomNumber).toBe(randomNumber)
        expect(newJustPutIt).not.toBe(justPutIt)
        expect(newThankYouNext).toBe(thankYouNext)
      })
    })

    it('should store revalidation data in the prefetch cache', async () => {
      const browser = await next.browser('/revalidate')
      const justPutIt = await browser.elementByCss('#justputit').text()
      await browser.elementByCss('#revalidate-justputit').click()

      await retry(async () => {
        const newJustPutIt = await browser.elementByCss('#justputit').text()
        expect(newJustPutIt).not.toBe(justPutIt)
      })

      const newJustPutIt = await browser.elementByCss('#justputit').text()

      await browser
        .elementByCss('#navigate-client')
        .click()
        .waitForElementByCss('#inc')
      await browser
        .elementByCss('#navigate-revalidate')
        .click()
        .waitForElementByCss('#revalidate-justputit')

      const newJustPutIt2 = await browser.elementByCss('#justputit').text()

      expect(newJustPutIt).toEqual(newJustPutIt2)
    })

    it('should revalidate when cookies.set is called', async () => {
      const browser = await next.browser('/revalidate')
      const randomNumber = await browser
        .elementByCss('#random-cookie', { state: 'attached' })
        .text()

      await browser.elementByCss('#set-cookie').click()

      await retry(async () => {
        const newRandomNumber = await browser
          .elementByCss('#random-cookie')
          .text()

        expect(newRandomNumber).not.toBe(randomNumber)
      })
    })

    it('should invalidate client cache on other routes when cookies.set is called', async () => {
      const browser = await next.browser('/mutate-cookie')
      await browser.elementByCss('#update-cookie').click()

      let cookie
      await retry(async () => {
        cookie = await browser.elementByCss('#value').text()
        expect(parseInt(cookie)).toBeGreaterThan(0)
      })

      // Make sure the route is cached
      await browser.elementByCss('#page-2').click()
      await browser.elementByCss('#back').click()

      // Modify the cookie
      await browser.elementByCss('#update-cookie').click()
      let newCookie
      await retry(async () => {
        newCookie = await browser.elementByCss('#value').text()
        expect(newCookie).not.toBe(cookie)
        expect(parseInt(newCookie)).toBeGreaterThan(0)
      })

      // Navigate to another page and make sure the cookie is not cached
      await browser.elementByCss('#page-2').click()
      const otherPageCookie = await browser.elementByCss('#value').text()
      expect(otherPageCookie).toEqual(newCookie)
    })

    // TODO: investigate flakey behavior with revalidate
    it('should revalidate when cookies.set is called in a client action', async () => {
      const browser = await next.browser('/revalidate')
      await browser.refresh()

      let randomCookie
      await retry(async () => {
        randomCookie = JSON.parse(
          await browser.elementByCss('#random-cookie').text()
        ).cookie.value
      })

      await browser.elementByCss('#another').click()
      await retry(async () => {
        expect(await browser.elementByCss('#title').text()).toBe(
          'another route'
        )
      })

      const newRandomCookie = JSON.parse(
        await browser.elementByCss('#random-cookie').text()
      ).cookie.value

      console.log(456, await browser.elementByCss('body').text())

      // Should be the same value
      expect(randomCookie).toEqual(newRandomCookie)

      await browser.elementByCss('#back').click()

      // Modify the cookie
      await browser.elementByCss('#set-cookie').click()

      // Should be different
      let revalidatedRandomCookie
      await retry(async () => {
        revalidatedRandomCookie = JSON.parse(
          await browser.elementByCss('#random-cookie').text()
        ).cookie.value
        expect(revalidatedRandomCookie).not.toBe(randomCookie)
      })

      await browser.elementByCss('#another').click()

      // The other page should be revalidated too
      await retry(async () => {
        const newRandomCookie = await JSON.parse(
          await browser.elementByCss('#random-cookie').text()
        ).cookie.value
        expect(revalidatedRandomCookie).toBe(newRandomCookie)
      })
    })

    it.each(['tag', 'path'])(
      'should invalidate client cache when %s is revalidated',
      async (type) => {
        const browser = await next.browser('/revalidate')
        await browser.refresh()

        const original = await browser.elementByCss('#thankyounext').text()

        await browser.elementByCss('#another').click()
        await retry(async () => {
          expect(await browser.elementByCss('#title').text()).toBe(
            'another route'
          )
        })

        await retry(async () => {
          const another = await browser.elementByCss('#thankyounext').text()
          expect(another).toEqual(original)
        })

        await browser.elementByCss('#back').click()
        await retry(async () => {
          expect(await browser.elementByCss('#title').text()).toBe('revalidate')
        })

        switch (type) {
          case 'tag':
            await browser.elementByCss('#revalidate-thankyounext').click()
            break
          case 'path':
            await browser.elementByCss('#revalidate-path').click()
            break
          default:
            throw new Error(`Invalid type: ${type}`)
        }

        // Should be different
        let revalidated
        await retry(async () => {
          revalidated = await browser.elementByCss('#thankyounext').text()
          expect(revalidated).not.toBe(original)
        })

        await browser.elementByCss('#another').click()
        await retry(async () => {
          expect(await browser.elementByCss('#title').text()).toBe(
            'another route'
          )
        })

        // The other page should be revalidated too
        await retry(async () => {
          const another = await browser.elementByCss('#thankyounext').text()
          expect(another).toBe(revalidated)
        })
      }
    )

    it('should return 400 for malformed or non-array server action arguments', async () => {
      const browser = await next.browser('/client-static')

      let actionId: string | undefined
      await browser.page().route('**/*', async (route) => {
        const request = route.request()
        const headers = request.headers()
        if (request.method() === 'POST' && headers['next-action']) {
          actionId = headers['next-action']
        }
        await route.continue()
      })

      await browser.elementByCss('#increment').click()
      await retry(async () => {
        expect(actionId).toBeDefined()
      })
      await browser.page().unroute('**/*')

      const malformedRes = await next.fetch('/client-static', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          Accept: 'text/x-component',
          'Next-Action': actionId!,
        },
        body: 'ZAP%n%s',
      })
      expect(malformedRes.status).toBe(400)

      const nonArrayRes = await next.fetch('/client-static', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          Accept: 'text/x-component',
          'Next-Action': actionId!,
        },
        body: '1234567890',
      })
      expect(nonArrayRes.status).toBe(400)
    })
  })

  describe('caching disabled by default', () => {
    it('should use no-store as default for server action', async () => {
      const browser = await next.browser('/no-caching-in-actions')
      await browser
        .waitForElementByCss('#trigger-fetch')
        .click()
        .waitForElementByCss('#fetched-data')

      const getNumber = async () =>
        JSON.parse(await browser.elementByCss('#fetched-data').text())

      const firstNumber = await getNumber()

      await browser.waitForElementByCss('#trigger-fetch').click()

      await retry(async () => {
        const newNumber = await getNumber()
        // Expect that the number changes on each click
        expect(newNumber).not.toBe(firstNumber)
      })
    })

    it('should not override force-cache in server action', async () => {
      const browser = await next.browser('/no-caching-in-actions/force-cache')
      await browser
        .waitForElementByCss('#trigger-fetch')
        .click()
        .waitForElementByCss('#fetched-data')

      const getNumber = async () =>
        JSON.parse(await browser.elementByCss('#fetched-data').text())

      const firstNumber = await getNumber()

      await browser.waitForElementByCss('#trigger-fetch').click()

      await retry(async () => {
        const newNumber = await getNumber()
        // Expect that the number is the same on each click
        expect(newNumber).toBe(firstNumber)
      })
    })

    // Implicit force-cache
    it('should not override revalidate in server action', async () => {
      const browser = await next.browser('/no-caching-in-actions/revalidate')
      await browser
        .waitForElementByCss('#trigger-fetch')
        .click()
        .waitForElementByCss('#fetched-data')

      const getNumber = async () =>
        JSON.parse(await browser.elementByCss('#fetched-data').text())

      const firstNumber = await getNumber()

      await browser.waitForElementByCss('#trigger-fetch').click()

      await retry(async () => {
        const newNumber = await getNumber()
        // Expect that the number is the same on each click
        expect(newNumber).toBe(firstNumber)
      })
    })
  })
})
