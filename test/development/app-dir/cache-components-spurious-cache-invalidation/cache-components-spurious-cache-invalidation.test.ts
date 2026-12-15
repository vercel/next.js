import { nextTestSetup } from 'e2e-utils'
import { retry, waitFor } from 'next-test-utils'
import * as nodeFs from 'node:fs'
import * as nodePath from 'node:path'
import { readCachedValue, waitForStableCachedValue } from './cache-values'

// In dev, `"use cache"` entries must only be discarded when something they
// can depend on changes (their code, or env) — and, conversely, they must
// never survive into a different dev server run, where the code may have
// changed while the server was down.

describe('cache-components-spurious-cache-invalidation', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: nodePath.join(__dirname, 'fixtures/default'),
  })

  // Serving the added page requires the file watcher to have processed
  // everything up to and including this addition, plus a compile — so any
  // invalidation that an earlier change could have caused has landed by now,
  // and a negative ("the cached value didn't change") can be asserted right
  // after, instead of waiting out an arbitrary settling period.
  async function addPageAndWaitUntilServable(pathname: string) {
    await next.patchFile(
      `app${pathname}/page.tsx`,
      `export default function Page() { return <p>${pathname}</p> }`
    )
    await retry(async () => {
      expect((await next.fetch(pathname)).status).toBe(200)
    }, 15_000)
  }

  // Turbopack-only: on webpack, adding a page recompiles the server bundle
  // (the compiled-in client router filter changes), which replaces the
  // serving module instances, so module state doesn't survive there.
  if (isTurbopack) {
    it('keeps module state when an unrelated page is added', async () => {
      async function readRenderCount() {
        const html = await (await next.fetch('/')).text()
        const match = html.match(/id="render-count">(\d+)</)
        expect(match).not.toBeNull()
        return Number(match![1])
      }

      const first = await readRenderCount()
      const second = await readRenderCount()
      expect(second).toBeGreaterThan(first)

      try {
        await addPageAndWaitUntilServable('/unrelated')
        await waitFor(2000)
        // If the page add re-evaluated the module, the counter restarted
        // from zero.
        expect(await readRenderCount()).toBeGreaterThan(second)
        await waitFor(2000)
        expect(await readRenderCount()).toBeGreaterThan(second)
      } finally {
        if (nodeFs.existsSync(nodePath.join(next.testDir, 'app/unrelated'))) {
          await next.deleteFile('app/unrelated/page.tsx')
        }
      }
    })
  }

  it('discards use cache entries when an env file changes', async () => {
    const browser = await next.browser('/')
    const stableValue = await waitForStableCachedValue(next, browser)

    // The page reads this var, so its output depends on the change.
    await next.patchFile('.env', 'NEXT_PUBLIC_CACHE_BUSTER=busted')

    try {
      await retry(async () => {
        await browser.loadPage(next.url + '/')
        expect(await browser.elementById('env-value').text()).toBe('busted')
        expect(await readCachedValue(browser)).not.toBe(stableValue)
      }, 15_000)
    } finally {
      await next.deleteFile('.env')
    }
  })

  it('refetches server components when an env change does not affect compiled output', async () => {
    const browser = await next.browser('/')
    await waitForStableCachedValue(next, browser)

    await browser.loadPage(next.url + '/')
    expect(await browser.elementById('runtime-env-value').text()).toBe('unset')

    // This var is only read at render time, so the rebuild after the env
    // change is a no-op.
    await next.patchFile('.env', 'RUNTIME_GREETING=hello')

    try {
      await retry(async () => {
        // Deliberately no reload here.
        expect(await browser.elementById('runtime-env-value').text()).toBe(
          'hello'
        )
      }, 15_000)
    } finally {
      await next.deleteFile('.env')
    }
  })
})
