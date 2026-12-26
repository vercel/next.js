import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Playwright } from 'next-webdriver'

describe('legacy-history-router-state', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function expectPage(browser: Playwright, name: 'home' | 'other') {
    await retry(async () => {
      expect(await browser.elementByCss('#children-page').text()).toBe(
        `children ${name}`
      )
      expect(await browser.elementByCss('#slot-page').text()).toBe(
        `slot ${name}`
      )
    })
  }

  // History entries written by an older Next.js build store the router state
  // tree with the parallel routes as an object keyed by slot name, e.g.
  // `['', { children: [...], slot: [...] }]`. After a deployment, the new
  // client can be asked to restore such an entry (e.g. a reload followed by a
  // back/forward navigation), so it has to accept that shape.
  it('restores a history entry whose router state tree uses the legacy object form', async () => {
    const browser = await next.browser('/')
    await expectPage(browser, 'home')
    // Survives soft navigations, but not a document reload.
    await browser.eval('window.__NO_RELOAD_MARKER = true')

    await browser.elementByCss('#link-other').click()
    await expectPage(browser, 'other')
    await browser.back()
    await expectPage(browser, 'home')

    // Rewrite the stored tree of the current (home) history entry into the
    // legacy object form. `History.prototype.replaceState` is the browser's
    // original implementation, which bypasses the app router's patched
    // `history.replaceState` (that one would copy the current Next.js state
    // over the value written here).
    const legacyTree = await browser.eval(`(() => {
      function toLegacy(tree) {
        const [segment, parallelRoutes, ...rest] = tree
        const entries = Array.isArray(parallelRoutes)
          ? parallelRoutes
          : Object.entries(parallelRoutes)
        const legacyParallelRoutes = {}
        for (const [key, child] of entries) {
          legacyParallelRoutes[key] = toLegacy(child)
        }
        return [segment, legacyParallelRoutes, ...rest]
      }
      const state = window.history.state
      const internal = state.__PRIVATE_NEXTJS_INTERNALS_TREE
      History.prototype.replaceState.call(
        window.history,
        {
          ...state,
          __PRIVATE_NEXTJS_INTERNALS_TREE: {
            ...internal,
            tree: toLegacy(internal.tree),
          },
        },
        '',
        window.location.href
      )
      return window.history.state.__PRIVATE_NEXTJS_INTERNALS_TREE.tree
    })()`)
    // Sanity check: the entry now stores the legacy object form, with both
    // the `children` and the named `slot` parallel routes.
    expect(Array.isArray(legacyTree[1])).toBe(false)
    expect(Object.keys(legacyTree[1]).sort()).toEqual(['children', 'slot'])

    await browser.forward()
    await expectPage(browser, 'other')
    // Traverse back into the entry with the legacy tree.
    await browser.back()
    await expectPage(browser, 'home')
    expect(await browser.url()).toBe(`${next.url}/`)

    // Restoring the entry was a soft navigation, not a document reload.
    expect(await browser.eval('window.__NO_RELOAD_MARKER')).toBe(true)
  })
})
