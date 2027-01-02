import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Page, Request } from 'playwright'

function isRefreshRequest(request: Request) {
  return (
    new URL(request.url()).pathname === '/' && request.headers().rsc === '1'
  )
}

describe('document navigation during router.refresh()', () => {
  const { next, isNextDev } = nextTestSetup({ files: __dirname })

  async function openPage() {
    let page: Page
    await next.browser('/', {
      beforePageLoad(value) {
        page = value
      },
    })
    await page!.locator('#rendered-at').waitFor()
    return page!
  }

  it.each(['browser navigation', 'location.assign'] as const)(
    'allows %s to leave the page while a refresh is in flight',
    async (method) => {
      if (isNextDev) {
        await next.render('/target')
      }
      const page = await openPage()
      const target = new URL('/target', page.url()).href

      await Promise.all([
        page.waitForRequest(isRefreshRequest),
        page.getByRole('button', { name: 'Refresh' }).click(),
      ])

      if (method === 'browser navigation') {
        await page.goto(target)
      } else {
        await Promise.all([
          page.waitForURL(target, { timeout: 5000 }),
          page.evaluate((url) => window.location.assign(url), target),
        ])
      }

      expect(await page.getByRole('heading').textContent()).toBe('Target page')
      expect(page.url()).toBe(target)
    }
  )

  it('falls back to a document load when a refresh request fails on the current page', async () => {
    const page = await openPage()
    const initial = await page.locator('#rendered-at').textContent()

    await page.route('**/*', async (route) => {
      if (isRefreshRequest(route.request())) {
        await route.abort('failed')
      } else {
        await route.fallback()
      }
    })

    await Promise.all([
      page.waitForEvent(
        'framenavigated',
        (frame) => frame === page.mainFrame()
      ),
      page.getByRole('button', { name: 'Refresh' }).click(),
    ])

    await retry(async () => {
      expect(await page.locator('#rendered-at').textContent()).not.toBe(initial)
    })
  })

  it('restores refreshed data when going back after a client navigation', async () => {
    const page = await openPage()
    const initial = await page.locator('#rendered-at').textContent()

    await page.getByRole('button', { name: 'Refresh' }).click()
    await retry(async () => {
      expect(await page.locator('#rendered-at').textContent()).not.toBe(initial)
    })
    const refreshed = await page.locator('#rendered-at').textContent()

    await page.getByRole('link', { name: 'Target' }).click()
    await page.waitForURL('**/target')
    await page.goBack()

    expect(await page.locator('#rendered-at').textContent()).toBe(refreshed)
  })
})
