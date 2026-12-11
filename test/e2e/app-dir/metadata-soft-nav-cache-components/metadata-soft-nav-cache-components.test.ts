import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'

// Regression test for GitHub #95268: with Cache Components + `partialPrefetching`,
// the metadata `<title>` is permanently dropped after a client-side navigation
// to a route with dynamic `generateMetadata` whose prefetch has already settled.
// The prefetch caches the route's App Shell, whose head does not include the
// dynamic title; the subsequent navigation must replace that prefetched head
// with the full head from the dynamic response. Previously it did not, so the
// title never appeared (only a hard reload fixed it).
describe('metadata-soft-nav-cache-components', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  if (isNextDev) {
    test('disabled in development', () => {})
    return
  }

  it.each([
    ['/static-meta', 'Static Meta | Site', 'Static Meta | Site'],
    ['/slow', 'Slow Page | Site', 'Updated Title | Site'],
  ])(
    'keeps the title during a streamed action refresh of %s',
    async (path, initialTitle, updatedTitle) => {
      const browser = await next.browser(path, {
        async beforePageLoad(page: Playwright.Page) {
          await page.addInitScript((heldTitle) => {
            const fetchResponse = window.fetch.bind(window)
            window.fetch = async (input, init) => {
              const response = await fetchResponse(input, init)
              if (!new Headers(init?.headers).has('next-action')) {
                return response
              }

              // Hold only the Flight row that contains the title. The real
              // action response can update the page before metadata is ready.
              const text = await response.text()
              const rows = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
              const titleRow = rows.findIndex(
                (row) => row.includes('"title"') && row.includes(heldTitle)
              )
              if (titleRow === -1) {
                return new Response(text, response)
              }

              const [title] = rows.splice(titleRow, 1)
              const encoder = new TextEncoder()
              return new Response(
                new ReadableStream({
                  start(controller) {
                    document.addEventListener(
                      'release-title',
                      () => {
                        controller.enqueue(encoder.encode(title))
                        controller.close()
                      },
                      { once: true }
                    )
                    controller.enqueue(encoder.encode(rows.join('')))
                    document.documentElement.dataset.titleRowHeld = 'true'
                  },
                }),
                response
              )
            }
          }, updatedTitle)
        },
      })

      try {
        await retry(async () => {
          expect(await browser.eval(() => document.title)).toBe(initialTitle)
        })
        await browser.elementByCss('button[value="Updated Title"]').click()

        try {
          await retry(async () => {
            expect(await browser.elementByCss('#title-revision').text()).toBe(
              'Updated Title'
            )
            expect(
              await browser.eval(
                () => document.documentElement.dataset.titleRowHeld
              )
            ).toBe('true')
          })
          expect(await browser.eval(() => document.title)).toBe(initialTitle)
        } finally {
          await browser.eval(() =>
            document.dispatchEvent(new Event('release-title'))
          )
        }

        await retry(async () => {
          expect(await browser.eval(() => document.title)).toBe(updatedTitle)
        })
        if (path === '/slow') {
          await browser.elementByCss('button[value="remove"]').click()
          await retry(async () => {
            expect(await browser.elementByCss('#title-revision').text()).toBe(
              'remove'
            )
            expect(await browser.eval(() => document.title)).toBe('')
          })
        }
      } finally {
        await browser.deleteCookies()
      }
    }
  )

  it('applies dynamic metadata after navigating to an already-prefetched route', async () => {
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    let page: Playwright.Page = null as any
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    expect(await browser.eval(() => document.title)).toBe('Home Default')

    // Reveal the link and let its prefetch fully settle (act waits for the
    // prefetch requests to complete). This caches the route's App Shell, whose
    // head does NOT include the dynamic metadata title.
    await act(async () => {
      await browser.elementByCss('input[data-link-accordion="/slow"]').click()
    })

    // Navigate to the now-prefetched route.
    await act(
      async () => {
        await browser.elementByCss('a[href="/slow"]').click()
      },
      { includes: 'Slow content' }
    )

    await browser.waitForElementByCss('#slow-content')

    // The title must resolve to the route's own metadata, merged with the
    // layout's template — not be permanently dropped to an empty string.
    await retry(async () => {
      expect(await browser.eval(() => document.title)).toBe('Slow Page | Site')
    })
  })

  it('does not blank a complete static title when navigating to a prefetched route with a dynamic body', async () => {
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    let page: Playwright.Page = null as any
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    expect(await browser.eval(() => document.title)).toBe('Home Default')

    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/static-meta"]')
        .click()
    })

    await act(
      async () => {
        await browser.elementByCss('a[href="/static-meta"]').click()
      },
      { includes: 'Static meta content' }
    )

    await browser.waitForElementByCss('#static-meta-content')

    await retry(async () => {
      expect(await browser.eval(() => document.title)).toBe(
        'Static Meta | Site'
      )
    })
  })
})
