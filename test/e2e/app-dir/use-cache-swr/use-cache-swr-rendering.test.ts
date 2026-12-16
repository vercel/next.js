import { retry } from 'next-test-utils'
import { randomUUID } from 'crypto'
import escapeStringRegexp from 'escape-string-regexp'
import { createRouterAct } from 'router-act'
import type * as Playwright from 'playwright'
import { getCacheOutput, setupUseCacheSWR } from '../use-cache-swr-test-utils'

function defer(callback: () => Promise<void>) {
  return {
    [Symbol.asyncDispose]: callback,
  }
}

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('use-cache-swr', () => {
  const {
    next,
    dataRequestCountsByKey,
    heldResponseKeys,
    releaseDataResponses,
  } = setupUseCacheSWR(__dirname)

  async function warmData(id: string) {
    const initial: { value: string; createdAt: number } = await next
      .fetch(`/caller-context/warm?id=${id}`)
      .then((response) => response.json())
    await retry(
      () => {
        expect(Date.now() - initial.createdAt).toBeGreaterThan(1100)
      },
      5000,
      100
    )
    outputIndex = next.cliOutput.length
    return initial
  }

  function expectOneWrite(id: string) {
    expect(getOutput()).toIncludeRepeated(
      `PersistentCacheHandler::set [^\\r\\n]*${escapeStringRegexp(JSON.stringify([id]))}`,
      1
    )
  }

  let outputIndex: number

  beforeEach(() => {
    outputIndex = next.cliOutput.length
  })

  function getOutput() {
    return getCacheOutput(next.cliOutput.slice(outputIndex))
  }

  async function fetchRdcDocument(key: string, foregroundCacheKey: string) {
    const response = await next.fetch('/rdc', {
      headers: {
        cookie: `key=${key}; foregroundCacheKey=${foregroundCacheKey}`,
      },
    })
    expect(response.status).toBe(200)
    return response.text()
  }

  function expectConsistentCacheValue(
    response: string,
    key: string,
    version: number
  ) {
    const values =
      response.match(new RegExp(`${escapeStringRegexp(key)}-v\\d+`, 'g')) ?? []
    expect([...new Set(values)]).toEqual([`${key}-v${version}`])
  }

  async function prepareStaleCacheEntry(key: string) {
    // The warmup request uses a separate foreground key so the next request
    // starts a new cache fill that the test can hold.
    expectConsistentCacheValue(
      await fetchRdcDocument(key, `${key}:warmup`),
      key,
      1
    )
    const warmedAt = Date.now()
    await retry(() => {
      expect(Date.now() - warmedAt).toBeGreaterThan(1100)
    })
    outputIndex = next.cliOutput.length
  }

  async function waitForRevalidationAndForegroundRead(
    key: string,
    foregroundCacheKey: string
  ) {
    await retry(() => {
      expect(dataRequestCountsByKey.get(key)).toBe(2)
      expect(dataRequestCountsByKey.get(foregroundCacheKey)).toBe(1)
    })
  }

  async function waitForCacheHandlerWrite(key: string) {
    const keyPattern = escapeStringRegexp(JSON.stringify(key))
    await retry(() => {
      expect(getOutput()).toMatch(
        new RegExp(`PersistentCacheHandler::set[^\\r\\n]*${keyPattern}`)
      )
    })
  }

  async function expectRevalidatedCacheEntry(key: string) {
    await waitForCacheHandlerWrite(key)
    expectConsistentCacheValue(
      await fetchRdcDocument(key, `${key}:warmup`),
      key,
      2
    )
  }

  async function createRdcBrowser(
    key: string,
    foregroundCacheKey: string,
    pathname = '/rdc/links'
  ) {
    let page: Playwright.Page
    const { browser, response } = await next.browserWithResponse(pathname, {
      async beforePageLoad(browserPage: Playwright.Page) {
        page = browserPage
        await page.context().addCookies([
          { name: 'key', value: key, url: next.url },
          {
            name: 'foregroundCacheKey',
            value: foregroundCacheKey,
            url: next.url,
          },
        ])
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })
    return { browser, act, response }
  }

  async function expectCachedRdcNavigation(
    browser: Awaited<ReturnType<typeof next.browser>>,
    act: ReturnType<typeof createRouterAct>,
    key: string
  ) {
    // The embedded runtime prerender must cache the page for a return
    // navigation without a server request.
    await act(
      async () => {
        await browser
          .elementByCss('input[data-link-accordion="/rdc/return"]')
          .click()
        await browser.elementByCss('a[href="/rdc/return"]').click()
      },
      { includes: 'Return to cached page' }
    )
    await act(async () => {
      await browser.elementByCss('input[data-link-accordion="/rdc"]').click()
      await browser.elementByCss('a[href="/rdc"]').click()
    }, 'no-requests')
    expect(await browser.elementById('rdc-value').text()).toBe(`${key}-v1`)
  }

  // @force-gate prefetching
  it('serves the same stale value in HTML, hydration data, and the embedded runtime prefetch while revalidation is pending', async () => {
    const key = `rdc-document-${randomUUID()}`
    const foregroundCacheKey = `${key}:foreground`
    await prepareStaleCacheEntry(key)
    heldResponseKeys.add(key)
    heldResponseKeys.add(foregroundCacheKey)
    const pendingDocument = createRdcBrowser(key, foregroundCacheKey, '/rdc')
    try {
      await waitForRevalidationAndForegroundRead(key, foregroundCacheKey)
      // Finish the foreground fill while revalidation stays pending. The
      // document and its embedded runtime prerender must both use the stale
      // entry.
      releaseDataResponses(foregroundCacheKey)
      const { browser, response, act } = await pendingDocument
      await using _ = defer(() => browser.deleteCookies())
      expect(await browser.elementById('rdc-value').text()).toBe(`${key}-v1`)
      expectConsistentCacheValue(await response.text(), key, 1)
      await expectCachedRdcNavigation(browser, act, key)
    } finally {
      releaseDataResponses(foregroundCacheKey)
      releaseDataResponses(key)
      await pendingDocument
    }
    await expectRevalidatedCacheEntry(key)
  })

  // @force-gate prefetching
  it('serves the same stale value in navigation data and the embedded runtime prefetch while revalidation is pending', async () => {
    const key = `rdc-navigation-${randomUUID()}`
    const foregroundCacheKey = `${key}:foreground`
    await prepareStaleCacheEntry(key)
    const { browser, act } = await createRdcBrowser(key, foregroundCacheKey)
    await using _ = defer(() => browser.deleteCookies())
    heldResponseKeys.add(key)
    heldResponseKeys.add(foregroundCacheKey)
    const pendingNavigation = act(
      async () => {
        await browser
          .elementByCss(
            'input[data-link-accordion="/rdc"][data-prefetch="false"]'
          )
          .click()
        await browser.elementByCss('a[href="/rdc"]').click()
      },
      { includes: `${key}-v1` }
    )
    try {
      await waitForRevalidationAndForegroundRead(key, foregroundCacheKey)
      // The navigation and its embedded runtime prerender must finish before
      // background revalidation completes.
      releaseDataResponses(foregroundCacheKey)
      await pendingNavigation
      expect(await browser.elementById('rdc-value').text()).toBe(`${key}-v1`)
      await expectCachedRdcNavigation(browser, act, key)
    } finally {
      releaseDataResponses(foregroundCacheKey)
      releaseDataResponses(key)
      await pendingNavigation
    }
    await expectRevalidatedCacheEntry(key)
  })

  // @force-gate prefetching
  it("reuses the prospective prerender's stale value in the final runtime prerender after background revalidation completes", async () => {
    const key = `rdc-prefetch-${randomUUID()}`
    const foregroundCacheKey = `${key}:foreground`
    await prepareStaleCacheEntry(key)
    const { browser, act } = await createRdcBrowser(key, foregroundCacheKey)
    await using _ = defer(() => browser.deleteCookies())
    heldResponseKeys.add(key)
    heldResponseKeys.add(foregroundCacheKey)
    const pendingPrefetch = act(
      async () => {
        await browser
          .elementByCss(
            'input[data-link-accordion="/rdc"][data-prefetch="true"]'
          )
          .click()
      },
      { includes: `${key}-v1`, kind: 'runtime' }
    )
    try {
      await waitForRevalidationAndForegroundRead(key, foregroundCacheKey)
      // Complete revalidation while the foreground fill still holds the
      // prospective prerender open. The final prerender must reuse the stale
      // RDC entry despite the new handler value.
      releaseDataResponses(key)
      await waitForCacheHandlerWrite(key)
      releaseDataResponses(foregroundCacheKey)
      await pendingPrefetch
      await act(async () => {
        await browser.elementByCss('a[href="/rdc"]').click()
      }, 'no-requests')
      expect(await browser.elementById('rdc-value').text()).toBe(`${key}-v1`)
    } finally {
      releaseDataResponses(foregroundCacheKey)
      releaseDataResponses(key)
      await pendingPrefetch
    }
    await expectRevalidatedCacheEntry(key)
  })

  // @force-gate dev
  it('completes dev validation with stale cached data without reporting uncached data while revalidation is pending', async () => {
    const key = 'rdc-validation'
    await next.render('/rdc/first')
    const warmedAt = Date.now()
    await retry(() => {
      expect(Date.now() - warmedAt).toBeGreaterThan(1100)
    })

    outputIndex = next.cliOutput.length
    heldResponseKeys.add(key)
    heldResponseKeys.add('rdc-second')
    const rendering = next.render$('/rdc/second')
    try {
      await retry(() => {
        expect(dataRequestCountsByKey.get(key)).toBe(2)
        expect(dataRequestCountsByKey.get('rdc-second')).toBe(1)
      }, 10_000)
      // Finish the cold fill to allow validation to start. Revalidation remains
      // held, so validation must reuse the stale RDC entry.
      releaseDataResponses('rdc-second')
      const $ = await rendering
      expect($('#rdc-value').text()).toBe(`${key}-v1`)

      // The uncached page logs after both reads in each render. Its second log
      // confirms validation consumed the entry before regeneration was
      // released.
      await retry(() => {
        expect(
          getOutput().match(/RDC validation second: rdc-validation-v1/g)
            ?.length ?? 0
        ).toBeGreaterThanOrEqual(2)
      })
      expect(getOutput()).not.toContain('encountered uncached data')
    } finally {
      releaseDataResponses('rdc-second')
      releaseDataResponses(key)
      await rendering
    }
  })

  it('currently gives nested callers stale data after background revalidation completes', async () => {
    const id = `caller-context-${randomUUID()}`
    const initial = await warmData(id)
    // Pause the page after its direct `readData()` call returns stale data. The
    // nested `readOuter()` calls start after the `outer:<id>` response
    // completes.
    heldResponseKeys.add(`outer:${id}`)
    const rendering = next.render$(`/caller-context?id=${id}`)
    try {
      await retry(() => {
        expect(dataRequestCountsByKey.get(`outer:${id}`)).toBeGreaterThan(0)
        expectOneWrite(id)
      })
      // Both nested calls currently reuse the direct call's stale value,
      // although the handler already contains the revalidated entry.
      releaseDataResponses(`outer:${id}`)
      const $ = await rendering
      expect($('#direct').text()).toBe(initial.value)
      expect($('#first').text()).toBe(initial.value)
      expect($('#first').text()).not.toBe('')
      expect($('#second').text()).toBe($('#first').text())
      expect(dataRequestCountsByKey.get(`fill:${id}`)).toBe(2)
      expectOneWrite(id)
    } finally {
      releaseDataResponses(`outer:${id}`)
      await rendering
    }
  })

  it('currently delays a direct stale read behind a nested foreground fill', async () => {
    const id = `caller-context-${randomUUID()}`
    const initial = await warmData(id)
    // Pause the nested `readData()` call at `fill:<id>`, then start the direct
    // call. The nested call requires fresh data. The direct call can use the
    // stale entry.
    heldResponseKeys.add(`fill:${id}`)
    heldResponseKeys.add(`direct-ready:${id}`)
    const rendering = next.render$(`/caller-context/foreground-first?id=${id}`)
    try {
      await retry(() => {
        expect(dataRequestCountsByKey.get(`fill:${id}`)).toBe(2)
        expect(
          dataRequestCountsByKey.get(`direct-ready:${id}`)
        ).toBeGreaterThan(0)
      })
      releaseDataResponses(`direct-ready:${id}`)
      releaseDataResponses(`fill:${id}`)
      const $ = await rendering
      expect($('#direct').text()).not.toBe(initial.value)
      expect($('#direct').text()).toBe($('#outer').text())
      expect($('#outer').text()).not.toBe(initial.value)
      expect($('#outer').text()).not.toBe('')
      expect(dataRequestCountsByKey.get(`fill:${id}`)).toBe(2)
      expectOneWrite(id)
    } finally {
      releaseDataResponses(`direct-ready:${id}`)
      releaseDataResponses(`fill:${id}`)
      await rendering
    }
  })

  // Development persists into its front cache before the configured write
  // fails, so that failure does not leave the same stale entry to retry.
  // @force-gate start
  it('retries background revalidation after its handler write fails', async () => {
    const id = `failed-refresh-${randomUUID()}`
    const initial = await warmData(id)
    const pathname = `/caller-context/warm?id=${id}`
    const stale = await next.fetch(pathname).then((response) => response.json())
    expect(stale.value).toBe(initial.value)
    await retry(() => {
      expect(getOutput()).toContain(
        `PersistentCacheHandler::write-failed caller-context:${id}`
      )
    })
    expect(dataRequestCountsByKey.get(`fill:${id}`)).toBe(2)
    const retried = await next
      .fetch(pathname)
      .then((response) => response.json())
    expect(retried.value).toBe(initial.value)
    await retry(() => {
      expect(dataRequestCountsByKey.get(`fill:${id}`)).toBe(3)
      expect(getOutput()).toContain(
        `PersistentCacheHandler::write-completed caller-context:${id}`
      )
    })
    const refreshed = await next
      .fetch(pathname)
      .then((response) => response.json())
    expect(refreshed.value).not.toBe(initial.value)
  })
})
