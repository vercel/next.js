import { nextTestSetup, type Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'
import * as nodeFs from 'node:fs'
import * as nodePath from 'node:path'
import { waitForStableCachedValue } from './cache-values'

describe('cache-components-spurious-cache-invalidation - persistent cache handler', () => {
  const { next } = nextTestSetup({
    files: nodePath.join(__dirname, 'fixtures/persistent-handler'),
  })

  it('discards use cache entries across dev server restarts', async () => {
    const browser = await next.browser('/')
    const stableValue = await waitForStableCachedValue(next, browser)

    await next.stop()

    // The custom cache handler persists entries on disk. Ensure they're
    // actually there — otherwise a fresh value after the restart wouldn't
    // prove anything (it could just mean nothing was persisted).
    const persistedEntries = nodeFs.readdirSync(
      nodePath.join(next.testDir, '.file-system-cache')
    )
    expect(persistedEntries.length).toBeGreaterThan(0)

    await next.start()

    const newBrowser = await next.browser('/')
    const newStableValue = await waitForStableCachedValue(next, newBrowser)
    expect(newStableValue).not.toBe(stableValue)
  })

  it('discards use cache entries when a previous run made the same edit', async () => {
    const browser = await next.browser('/')
    await waitForStableCachedValue(next, browser)

    const originalPage = await next.readFile('app/page.tsx')
    const editedPage = originalPage.replace(
      '<main>',
      '<main><p id="edited-marker">edited</p>'
    )
    expect(editedPage).not.toBe(originalPage)

    async function waitForMarker(b: Playwright, present: boolean) {
      await retry(async () => {
        await b.loadPage(next.url + '/')
        expect(await b.hasElementByCssSelector('#edited-marker')).toBe(present)
      }, 15_000)
    }

    try {
      await next.patchFile('app/page.tsx', editedPage)
      await waitForMarker(browser, true)
      const editedValue = await waitForStableCachedValue(next, browser)

      await next.stop()
      await next.start()

      // Even though the previous run persisted an entry for this exact code,
      // it must not be served: entries never carry over between runs.
      const newBrowser = await next.browser('/')
      await next.patchFile('app/page.tsx', originalPage)
      await waitForMarker(newBrowser, false)
      await next.patchFile('app/page.tsx', editedPage)
      await waitForMarker(newBrowser, true)

      const newEditedValue = await waitForStableCachedValue(next, newBrowser)
      expect(newEditedValue).not.toBe(editedValue)
    } finally {
      await next.patchFile('app/page.tsx', originalPage)
    }
  })
})
