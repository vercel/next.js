import { nextTestSetup } from 'e2e-utils'
import { retry, waitFor } from 'next-test-utils'
import type { Playwright } from 'next-webdriver'
import * as nodePath from 'node:path'

describe('route-change-refetch - App Router refetch count', () => {
  // Its own server: how often a change makes a tab refetch depends on what
  // has been compiled so far, and on tabs other tests leave open.
  const { next } = nextTestSetup({
    files: nodePath.join(__dirname, 'fixtures/app'),
  })

  // A refetch the dev server asked for carries the HMR refresh header, which
  // tells it apart from a navigation or a prefetch.
  async function startCountingRefetches(browser: Playwright) {
    await browser.eval(() => {
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      const win = window as any
      win.__refetches = 0
      const originalFetch = win.fetch
      win.fetch = (input: any, init: any) => {
        if (new Headers(init?.headers).get('next-hmr-refresh') === '1') {
          win.__refetches++
        }
        return originalFetch(input, init)
      }
    })
  }

  function countRefetches(browser: Playwright): Promise<number> {
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    return browser.eval(() => (window as any).__refetches)
  }

  it('refetches an open tab exactly once when a page is added', async () => {
    const browser = await next.browser('/counted')
    expect(await browser.elementById('counted').text()).toBe('counted')
    await startCountingRefetches(browser)

    await next.patchFile(
      'app/zz-added/page.tsx',
      `export default function Page() { return <p id="added">/zz-added</p> }`
    )
    await retry(async () => {
      expect((await next.fetch('/zz-added')).status).toBe(200)
    }, 15_000)
    await retry(async () => {
      expect(await countRefetches(browser)).toBe(1)
    }, 15_000)
    // A later one would mean the change was announced more than once.
    await waitFor(1000)
    expect(await countRefetches(browser)).toBe(1)
  })
})
