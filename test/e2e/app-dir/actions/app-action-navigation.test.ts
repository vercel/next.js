import { setupAppActionTest } from '../app-action-test-setup'
import { retry, waitFor } from 'next-test-utils'

// increment to trigger deploy tests: v1
describe('app-dir action handling', () => {
  const { next, isNextDev, isNextDeploy } = setupAppActionTest()

  it('should push new route when redirecting', async () => {
    const browser = await next.browser('/header')

    await browser.elementByCss('#setCookieAndRedirect').click()
    await retry(async () => {
      expect(await browser.elementByCss('#redirected').text()).toBe(
        'redirected'
      )
    })

    // Ensure we can navigate back
    await browser.back()

    await retry(async () => {
      expect(await browser.elementByCss('#setCookieAndRedirect').text()).toBe(
        'setCookieAndRedirect'
      )
    })
  })

  it('should replace current route when redirecting with type set to replace', async () => {
    const browser = await next.browser('/header')

    let historyLen = await browser.eval('window.history.length')
    // chromium's about:blank page is the first item in history
    expect(historyLen).toBe(2)

    await browser.elementByCss('#setCookieAndRedirectReplace').click()
    await retry(async () => {
      expect(await browser.elementByCss('#redirected').text()).toBe(
        'redirected'
      )
    })

    // Ensure we cannot navigate back
    historyLen = await browser.eval('window.history.length')
    // chromium's about:blank page is the first item in history
    expect(historyLen).toBe(2)
  })

  it('should not block navigation events while a server action is in flight', async () => {
    let browser = await next.browser('/client')

    await browser.elementByCss('#slow-inc').click()

    // navigate to server
    await browser.elementByCss('#navigate-server').click()
    // intentionally bailing after 2s so we don't retry to the point where the async function resolves
    await retry(
      async () => {
        expect(await browser.url()).toEqual(`${next.url}/server`)
      },
      2000,
      1000
    )

    browser = await next.browser('/server')

    await browser.elementByCss('#slow-inc').click()

    // navigate to client
    await browser.elementByCss('#navigate-client').click()
    // intentionally bailing after 2s so we don't retry to the point where the async function resolves
    await retry(
      async () => {
        expect(await browser.url()).toEqual(`${next.url}/client`)
      },
      2000,
      1000
    )
  })

  it('should not block router.back() while a server action is in flight', async () => {
    let browser = await next.browser('/')

    // click /client link to add a history entry
    await browser.elementByCss("[href='/client']").click()
    await browser.elementByCss('#slow-inc').click()

    await browser.back()

    // intentionally bailing after 2s so we don't retry to the point where the async function resolves
    await retry(
      async () => {
        expect(await browser.url()).toEqual(`${next.url}/`)
      },
      2000,
      1000
    )
  })

  it('should only submit action once when resubmitting an action after navigation', async () => {
    let requestCount = 0

    const browser = await next.browser('/server', {
      beforePageLoad(page) {
        page.on('request', (request) => {
          const url = new URL(request.url())
          // Only count POST requests to /server (form submissions)
          if (url.pathname === '/server' && request.method() === 'POST') {
            requestCount++
          }
        })
      },
    })

    async function submitForm() {
      await browser.elementById('name').type('foo')
      await browser.elementById('submit').click()
      await retry(async () => {
        expect(await browser.url()).toContain('/header')
      })
    }

    await submitForm()

    await browser.elementById('navigate-server').click()
    await retry(async () => {
      expect(await browser.url()).toContain('/server')
    })
    await browser.waitForIdleNetwork()

    requestCount = 0

    await submitForm()

    expect(requestCount).toBe(1)
  })

  it('should handle actions executed in quick succession', async () => {
    let requestCount = 0
    const browser = await next.browser('/use-transition', {
      beforePageLoad(page) {
        page.on('request', (request) => {
          const url = new URL(request.url())
          if (url.pathname === '/use-transition') {
            requestCount++
          }
        })
      },
    })

    expect(await browser.elementByCss('h1').text()).toBe('Transition is: idle')

    // The initial page request shouldn't count towards the request count.
    requestCount = 0

    const button = await browser.elementById('action-button')

    // fire off 6 successive requests by clicking the button 6 times
    for (let i = 0; i < 6; i++) {
      await button.click()

      // add a little bit of delay to simulate user behavior & give
      // the requests a moment to start running
      await waitFor(500)
    }

    expect(await browser.elementByCss('h1').text()).toBe(
      'Transition is: pending'
    )

    // each action takes 1 second,
    // so we override the default retry interval to 1 second
    // and duration to 6 seconds to allow for all actions to complete
    await retry(
      async () => {
        expect(await browser.elementByCss('h1').text()).toBe(
          'Transition is: idle'
        )
        expect(requestCount).toBe(6)
      },
      6000,
      1000
    )
  })

  it('should reset the form state when the action redirects to a page that contains the same form', async () => {
    const browser = await next.browser('/redirect')
    const input = await browser.elementByCss('input[name="name"]')
    const submit = await browser.elementByCss('button')

    expect(await browser.hasElementByCssSelector('#error')).toBe(false)

    await input.fill('foo')
    await submit.click()

    // The server action will fail validation and will return error state
    // verify that the error state is displayed
    await retry(async () => {
      expect(await browser.hasElementByCssSelector('#error')).toBe(true)
      expect(await browser.elementByCss('#error').text()).toBe(
        "Only 'justputit' is accepted."
      )
    })

    // The server action won't return an error state, it will just call redirect to itself
    // Validate that the form state is reset
    await input.fill('justputit')
    await submit.click()

    await retry(async () => {
      expect(await browser.hasElementByCssSelector('#error')).toBe(false)
    })
  })

  it('should invalidate the client router cache if the redirect action triggers a revalidation', async () => {
    const browser = await next.browser('/redirect')
    const input = await browser.elementByCss('input[name="name"]')
    const revalidateCheckbox = await browser.elementByCss(
      'input[name="revalidate"]'
    )
    const submit = await browser.elementByCss('button')
    const initialRandom = await browser.elementById('random-number').text()
    expect(initialRandom).toMatch(/\d+/)

    expect(await browser.hasElementByCssSelector('#error')).toBe(false)

    await input.fill('justputit')
    await revalidateCheckbox.check()
    await submit.click()

    await retry(async () => {
      expect(await browser.hasElementByCssSelector('#error')).toBe(false)
    })

    // go back to the page that was revalidated
    await browser.elementByCss('[href="/redirect"]').click()

    await browser.waitForElementByCss('#main-page')

    const newRandom = await browser.elementById('random-number').text()
    expect(newRandom).not.toBe(initialRandom)
  })

  // TODO(client-segment-cache): re-enable when this optimization is added back
  it.skip('should reset the form state when the action redirects to itself', async () => {
    const browser = await next.browser('/self-redirect')
    const requests = []
    browser.on('request', async (req) => {
      const url = new URL(req.url())

      if (url.pathname === '/self-redirect') {
        const headers = await req.allHeaders()
        if (headers['rsc']) {
          requests.push(req)
        }
      }
    })

    const input = await browser.elementByCss('input[name="name"]')
    const submit = await browser.elementByCss('button')

    expect(await browser.hasElementByCssSelector('#error')).toBe(false)

    await input.fill('foo')
    await submit.click()

    // The server action will fail validation and will return error state
    // verify that the error state is displayed
    await retry(async () => {
      expect(await browser.hasElementByCssSelector('#error')).toBe(true)
      expect(await browser.elementByCss('#error').text()).toBe(
        "Only 'justputit' is accepted."
      )
    })

    // The server action won't return an error state, it will just call redirect to itself
    // Validate that the form state is reset
    await input.fill('justputit')
    await submit.click()

    await retry(async () => {
      expect(await browser.hasElementByCssSelector('#error')).toBe(false)
    })

    // This verifies the redirect & server response happens in a single roundtrip,
    // if the redirect resource was static. In development, these responses are always
    // dynamically generated, so we only expect a single request for build/deploy.
    if (!isNextDev) {
      expect(requests.length).toBe(0)
    }
  })

  it('should work with interception routes', async () => {
    const browser = await next.browser('/interception-routes')

    await retry(async () => {
      expect(await browser.elementById('children-data').text()).toContain(
        'Open modal'
      )
    })

    await browser.elementByCss("[href='/interception-routes/test']").click()

    await retry(async () => {
      // verify the URL is correct
      expect(await browser.url()).toContain('interception-routes/test')
      // the intercepted text should appear
      expect(await browser.elementById('modal-data').text()).toContain(
        'in "modal"'
      )
    }, 10_000)

    // Submit the action
    await browser.elementById('submit-intercept-action').click()
    let responseElement = await browser.waitForElementByCss(
      '#submit-intercept-action-response'
    )

    expect(await responseElement.text()).toBe('Action Submitted (Intercepted)')

    await browser.refresh()

    // the modal text should be gone
    expect(await browser.hasElementByCssSelector('#modal-data')).toBeFalsy()

    // The page text should show
    await retry(async () => {
      expect(await browser.elementById('children-data').text()).toContain(
        'in "page"'
      )
    })

    // Submit the action
    await browser.elementById('submit-page-action').click()

    responseElement = await browser.waitForElementByCss(
      '#submit-page-action-response'
    )

    expect(await responseElement.text()).toBe('Action Submitted (Page)')
  })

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
        let browser = await next.browser('/action-discarding')
        await browser.waitForIdleNetwork()
        const initialRandomNumber = await browser
          .elementByCss('#cached-random')
          .text()

        await browser.elementByCss('#slow-action').click()

        // navigate to destination
        await browser.elementByCss('#navigate-destination').click()

        // wait for the 2s action to finish
        await waitFor(2000)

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

      // wait for the 2s action to finish
      await waitFor(2000)

      await retry(async () => {
        const newRandomNumber = await browser
          .elementByCss('#cached-random')
          .text()

        expect(newRandomNumber).not.toBe(initialRandomNumber)
      })
    })
  })
})
