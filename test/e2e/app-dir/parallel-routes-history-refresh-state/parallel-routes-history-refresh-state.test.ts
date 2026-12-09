import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Page, Request } from 'playwright'

describe('parallel-routes-history-refresh-state', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('preserves refreshState on history traversal across layout boundaries without a full reload', async () => {
    const documentRequests: string[] = []
    const browser = await next.browser('/items', {
      beforePageLoad(page: Page) {
        page.on('request', (request: Request) => {
          if (request.isNavigationRequest()) {
            documentRequests.push(new URL(request.url()).pathname)
          }
        })
      },
    })

    expect(await browser.elementById('sidebar-heading').text()).toBe(
      'Sidebar (page)'
    )
    expect(await browser.elementById('items-index').text()).toBe(
      'Select an item from the sidebar.'
    )

    // Set a marker on window to detect any full-page MPA reload.
    await browser.eval('window.__spaMarker = "ALIVE"')

    // Soft-navigate /items -> /items/widget-1. @sidebar has no [itemId]/page.tsx
    // so it reuses __PAGE__ from /items with refreshState ["/items", ""].
    await browser.elementById('go-widget-1').click()
    await retry(async () => {
      expect(await browser.elementById('item-heading').text()).toBe(
        'Item: widget-1'
      )
    })
    expect(await browser.elementById('sidebar-heading').text()).toBe(
      'Sidebar (page)'
    )

    // Soft-navigate across the (catalog) -> (account) layout boundary.
    await browser.elementById('go-settings').click()
    await retry(async () => {
      expect(await browser.elementById('settings-heading').text()).toBe(
        'Settings'
      )
    })

    // Trigger a revalidating Server Action to invalidate the client segment cache.
    await browser.elementById('revalidate-btn').click()
    await retry(async () => {
      expect(await browser.elementById('status').text()).toMatch(/^updated:/)
    })

    // Navigate back across the layout boundary to /items/widget-1.
    // createRenderTreeOnNavigation must preserve @sidebar's refreshState so
    // Next.js fetches /items alongside /items/widget-1 instead of mismatching
    // and falling back to a full MPA reload.
    await browser.back()
    await retry(async () => {
      expect(await browser.elementById('item-heading').text()).toBe(
        'Item: widget-1'
      )
    })
    expect(await browser.elementById('sidebar-heading').text()).toBe(
      'Sidebar (page)'
    )

    // Verify no hard MPA reload occurred.
    expect(await browser.eval('window.__spaMarker')).toBe('ALIVE')
    expect(documentRequests).toEqual(['/items'])
  })
})
