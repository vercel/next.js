import { randomUUID as uuid } from 'node:crypto'
import { load } from 'cheerio'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { createRouterAct } from 'router-act'
import type * as Playwright from 'playwright'

// @force-gate vercel && adapter
describe('adapter-on-miss', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      // Keep the prerender pending so we can exercise concurrent requests while
      // it runs. Stay below the proxy's 3s request-coalescing timeout.
      PRERENDER_DELAY_MS: String(2_000),
    },
  })
  let playwrightBrowser: Playwright.Browser

  beforeAll(async () => {
    await next.browser('/', {
      beforePageLoad(page: Playwright.Page) {
        playwrightBrowser = page.context().browser()!
      },
    })
  })

  async function fetchDocument(
    path: string,
    { caller = `document-${uuid()}` }: { caller?: string } = {}
  ) {
    const response = await next.fetch(path, {
      headers: { cookie: 'caller=' + caller },
      signal: AbortSignal.timeout(20_000),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    const $ = load(await response.text())
    return {
      $,
      response,
    }
  }

  function getCacheStatus(response: Response | Playwright.Response) {
    return typeof response.headers === 'function'
      ? (response.headers()['x-vercel-cache'] ?? null)
      : response.headers.get('x-vercel-cache')
  }

  async function createBrowser(
    path: string,
    { caller = `navigation-${uuid()}` }: { caller?: string } = {}
  ) {
    // Separate contexts give concurrent callers independent cookies and router
    // caches. The standard browser helper reuses its context and closes tabs.
    const context = await playwrightBrowser.newContext()
    await context.addCookies([{ name: 'caller', value: caller, url: next.url }])
    const page = await context.newPage()
    page.setDefaultTimeout(30_000)
    const responses: Playwright.Response[] = []
    page.on('response', (response) => {
      if (
        new URL(response.url()).pathname === path &&
        response.request().headers().rsc === '1'
      ) {
        responses.push(response)
      }
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })
    await page.goto(next.url)
    await page.waitForFunction('window.__NEXT_HYDRATED')
    return {
      page,
      responses,
      act,
      [Symbol.asyncDispose]: () => context.close(),
    }
  }

  type Browser = Awaited<ReturnType<typeof createBrowser>>

  function findNavigationResponse(browser: Browser) {
    const response = browser.responses.find((response) => {
      const headers = response.request().headers()
      return (
        headers.rsc === '1' &&
        headers['next-router-prefetch'] === undefined &&
        headers['next-router-segment-prefetch'] === undefined
      )
    })
    if (!response) {
      throw new Error('Expected an RSC navigation response')
    }
    return response
  }

  const uuidPattern =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

  async function waitForPrerenderToSettle(
    getPrerenderId: () => Promise<string>
  ): Promise<string> {
    let previousMarker: string | null = null
    return retry(async () => {
      const marker = await getPrerenderId()
      expect(marker).toMatch(uuidPattern)
      // The marker is never stored independently. Seeing it twice means the
      // requests reused a prerender, after any concurrent revalidations settled.
      const isStable = marker === previousMarker
      previousMarker = marker
      expect(isStable).toBe(true)
      return marker
    }, 30_000)
  }

  // @force-gate onMiss
  describe('cache misses render dynamically', () => {
    // TODO(on-miss): Figure out how to test:
    // `compute: 'resuming', response: 'initial' -> onMiss: 'dynamic'`
    // i.e. a non-empty HTML shell.
    // Normally, this'd require the fallback to expire by age, because
    // revalidating a tag does not trigger `onMiss`, so we need a way to exercise
    // that here without waiting for an expiration.

    // The annotations describe the unbuilt-parameter matcher handling the miss,
    // before it generates a more complete prerender for that parameter.
    it.each([
      // HTML matcher for unbuilt slugs: /partial-no-fallback/[slug]
      // compute: 'dynamic', response: 'empty' -> onMiss: 'dynamic'
      {
        description: 'a resumable shell',
        path: '/partial-no-fallback/unbuilt-html',
      },
      // HTML matcher for unbuilt slugs: /empty-html/[slug]
      // compute: 'dynamic', response: 'empty' -> onMiss: 'dynamic'
      {
        description: 'only resume data',
        path: '/empty-html/unbuilt-html',
      },
    ])(
      'serves dynamic HTML while prerendering $description',
      async ({ path }) => {
        const firstCaller = `document-${uuid()}`
        const secondCaller = `document-${uuid()}`
        const [firstDocument, secondDocument] = await Promise.all([
          fetchDocument(path, { caller: firstCaller }),
          fetchDocument(path, { caller: secondCaller }),
        ])

        // There is no fallback for this parameter. While the delayed prerender
        // runs, each caller must render dynamically and get a fresh marker.
        // Waiting for a shared prerender and resuming it would reuse its UUID.
        expect(getCacheStatus(firstDocument.response)).toBe('MISS')
        expect(getCacheStatus(secondDocument.response)).toBe('MISS')
        expect(firstDocument.$('#caller').text()).toBe(`Caller: ${firstCaller}`)
        expect(secondDocument.$('#caller').text()).toBe(
          `Caller: ${secondCaller}`
        )
        const firstMarker = firstDocument.$('#prerender-id').text()
        const secondMarker = secondDocument.$('#prerender-id').text()
        expect(firstMarker).toMatch(uuidPattern)
        expect(secondMarker).toMatch(uuidPattern)
        expect(secondMarker).not.toBe(firstMarker)

        const marker = await waitForPrerenderToSettle(async () => {
          const document = await fetchDocument(path)
          return document.$('#prerender-id').text()
        })

        expect(marker).not.toBe(firstMarker)
        expect(marker).not.toBe(secondMarker)

        // After the prerender, all new requests should be resumes, so they should share
        // the same marker.
        const caller = `document-${uuid()}`
        const resumedDocument = await fetchDocument(path, { caller })
        expect(resumedDocument.$('#prerender-id').text()).toBe(marker)
        expect(resumedDocument.$('#caller').text()).toBe(`Caller: ${caller}`)
      }
    )

    it.each([
      // RSC matcher for unbuilt slugs: /partial-no-fallback/[slug].rsc
      // compute: 'dynamic', response: 'empty' -> onMiss: 'dynamic'
      {
        description: 'a resumable shell',
        path: '/partial-no-fallback/unbuilt-navigation',
      },
      // RSC matcher for unbuilt slugs: /empty-html/[slug].rsc
      // compute: 'dynamic', response: 'empty' -> onMiss: 'dynamic'
      {
        description: 'only resume data',
        path: '/empty-html/unbuilt-navigation',
      },
    ])(
      'serves dynamic RSC while prerendering $description',
      async ({ path }) => {
        const firstCaller = `navigation-${uuid()}`
        const secondCaller = `navigation-${uuid()}`
        await using firstBrowser = await createBrowser(path, {
          caller: firstCaller,
        })
        await using secondBrowser = await createBrowser(path, {
          caller: secondCaller,
        })
        await Promise.all([
          firstBrowser.act(
            () => firstBrowser.page.locator(`a[href="${path}"]`).click(),
            { includes: `Caller: ${firstCaller}` }
          ),
          secondBrowser.act(
            () => secondBrowser.page.locator(`a[href="${path}"]`).click(),
            { includes: `Caller: ${secondCaller}` }
          ),
        ])
        expect(await firstBrowser.page.locator('#caller').innerText()).toBe(
          `Caller: ${firstCaller}`
        )
        expect(await secondBrowser.page.locator('#caller').innerText()).toBe(
          `Caller: ${secondCaller}`
        )
        expect(getCacheStatus(findNavigationResponse(firstBrowser))).toBe(
          'MISS'
        )
        expect(getCacheStatus(findNavigationResponse(secondBrowser))).toBe(
          'MISS'
        )

        // Both navigations must finish with independently rendered markers while
        // the shared prerender is pending, rather than wait to resume that prerender.
        const firstMarker = await firstBrowser.page
          .locator('#prerender-id')
          .innerText()
        const secondMarker = await secondBrowser.page
          .locator('#prerender-id')
          .innerText()
        expect(firstMarker).toMatch(uuidPattern)
        expect(secondMarker).toMatch(uuidPattern)
        expect(secondMarker).not.toBe(firstMarker)

        const marker = await waitForPrerenderToSettle(async () => {
          const caller = `navigation-${uuid()}`
          await using browser = await createBrowser(path, { caller })
          await browser.act(
            () => browser.page.locator(`a[href="${path}"]`).click(),
            { includes: `Caller: ${caller}` }
          )
          expect(await browser.page.locator('#caller').innerText()).toBe(
            `Caller: ${caller}`
          )
          return await browser.page.locator('#prerender-id').innerText()
        })

        expect(marker).not.toBe(firstMarker)
        expect(marker).not.toBe(secondMarker)

        // After the prerender, all new requests should be resumes, so they should share
        // the same marker.
        const caller = `navigation-${uuid()}`
        await using browser = await createBrowser(path, { caller })
        await browser.act(
          () => browser.page.locator(`a[href="${path}"]`).click(),
          { includes: `Caller: ${caller}` }
        )
        expect(await browser.page.locator('#caller').innerText()).toBe(
          `Caller: ${caller}`
        )
        expect(await browser.page.locator('#prerender-id').innerText()).toBe(
          marker
        )
      }
    )

    // RSC matcher for unbuilt slugs: /complete-html-dynamic-rsc/[slug].rsc
    // compute: 'dynamic', response: 'empty' -> onMiss: 'dynamic'
    it('serves dynamic RSC while prerendering complete HTML', async () => {
      const path = '/complete-html-dynamic-rsc/unbuilt'
      const firstCaller = `navigation-${uuid()}`
      const secondCaller = `navigation-${uuid()}`

      await using firstBrowser = await createBrowser(path, {
        caller: firstCaller,
      })
      await using secondBrowser = await createBrowser(path, {
        caller: secondCaller,
      })
      await Promise.all([
        firstBrowser.act(
          () => firstBrowser.page.locator(`a[href="${path}"]`).click(),
          { includes: firstCaller }
        ),
        secondBrowser.act(
          () => secondBrowser.page.locator(`a[href="${path}"]`).click(),
          { includes: secondCaller }
        ),
      ])
      expect(getCacheStatus(findNavigationResponse(firstBrowser))).toBe('MISS')
      expect(getCacheStatus(findNavigationResponse(secondBrowser))).toBe('MISS')

      // Despite having complete HTML, this prerender does not have complete RSC:
      // we pass a dynamic promise to a client component (which ignores it).
      // Each initial RSC miss must render independently while the prerender
      // runs in the background.
      const firstMarker = await firstBrowser.page
        .locator('#prerender-id')
        .innerText()
      const secondMarker = await secondBrowser.page
        .locator('#prerender-id')
        .innerText()
      expect(firstMarker).toMatch(uuidPattern)
      expect(secondMarker).toMatch(uuidPattern)
      expect(secondMarker).not.toBe(firstMarker)

      const marker = await waitForPrerenderToSettle(async () => {
        const caller = `navigation-${uuid()}`
        await using browser = await createBrowser(path, { caller })
        await browser.act(
          () => browser.page.locator(`a[href="${path}"]`).click(),
          { includes: caller }
        )
        return await browser.page.locator('#prerender-id').innerText()
      })
      expect(marker).not.toBe(firstMarker)
      expect(marker).not.toBe(secondMarker)

      // Once the prerender is ready, RSC must reuse its marker while resolving
      // the ignored promise with the new caller's own value.
      const caller = `navigation-${uuid()}`
      await using browser = await createBrowser(path, { caller })
      await browser.act(
        () => browser.page.locator(`a[href="${path}"]`).click(),
        { includes: caller }
      )
      expect(await browser.page.locator('#prerender-id').innerText()).toBe(
        marker
      )
    })
  })

  describe('ensureStatic = "navigation"', () => {
    // These parameters are omitted from generateStaticParams.
    // `ensureStatic = "navigation"` requires complete server output.
    // The first response must already use the prerender that later requests reuse.

    // It doesn't matter whether the fallback is empty or not -- the new param
    // should be prerendered blockingly either way.
    it.each([
      // HTML matcher for unbuilt slugs:
      // /ensure-static-navigation/empty-fallback/[slug]
      // compute: 'static', response: 'empty' -> onMiss: 'sync'
      {
        description: 'an empty generic fallback',
        path: '/ensure-static-navigation/empty-fallback/unbuilt-html',
      },
      // HTML matcher for unbuilt slugs:
      // /ensure-static-navigation/nonempty-fallback/[slug]
      // compute: 'static', response: 'empty' -> onMiss: 'sync'
      {
        description: 'a nonempty generic fallback',
        path: '/ensure-static-navigation/nonempty-fallback/unbuilt-html',
      },
    ])('blockingly prerenders HTML with $description', async ({ path }) => {
      const firstDocument = await fetchDocument(path)
      expect(getCacheStatus(firstDocument.response)).toBe('MISS')
      expect(firstDocument.$('#slug').text()).toBe('unbuilt-html')
      // A complete prerender must not contain the generic Suspense fallback.
      expect(firstDocument.$('#params-fallback')).toHaveLength(0)
      const marker = firstDocument.$('#prerender-id').text()
      expect(marker).toMatch(uuidPattern)

      const secondDocument = await fetchDocument(path)
      expect(secondDocument.$('#slug').text()).toBe('unbuilt-html')
      expect(secondDocument.$('#params-fallback')).toHaveLength(0)
      expect(secondDocument.$('#prerender-id').text()).toBe(marker)
    })

    // It doesn't matter whether the fallback is empty or not -- the new param
    // should be prerendered blockingly either way.
    it.each([
      // RSC matcher for unbuilt slugs:
      // /ensure-static-navigation/empty-fallback/[slug].rsc
      // compute: 'static', response: 'empty' -> onMiss: 'sync'
      {
        description: 'an empty generic fallback',
        path: '/ensure-static-navigation/empty-fallback/unbuilt-navigation',
      },
      // RSC matcher for unbuilt slugs:
      // /ensure-static-navigation/nonempty-fallback/[slug].rsc
      // compute: 'static', response: 'empty' -> onMiss: 'sync'
      {
        description: 'a nonempty generic fallback',
        path: '/ensure-static-navigation/nonempty-fallback/unbuilt-navigation',
      },
    ])('blockingly prerenders RSC with $description', async ({ path }) => {
      await using firstBrowser = await createBrowser(path)
      await firstBrowser.act(
        () => firstBrowser.page.locator(`a[href="${path}"]`).click(),
        { includes: 'prerender-id' }
      )
      expect(getCacheStatus(findNavigationResponse(firstBrowser))).toBe('MISS')
      expect(await firstBrowser.page.locator('#slug').innerText()).toBe(
        'unbuilt-navigation'
      )
      expect(await firstBrowser.page.locator('#params-fallback').count()).toBe(
        0
      )
      const marker = await firstBrowser.page
        .locator('#prerender-id')
        .innerText()
      expect(marker).toMatch(uuidPattern)

      await using secondBrowser = await createBrowser(path)
      await secondBrowser.act(
        () => secondBrowser.page.locator(`a[href="${path}"]`).click(),
        { includes: 'prerender-id' }
      )
      expect(await secondBrowser.page.locator('#slug').innerText()).toBe(
        'unbuilt-navigation'
      )
      expect(await secondBrowser.page.locator('#params-fallback').count()).toBe(
        0
      )
      expect(
        await secondBrowser.page.locator('#prerender-id').innerText()
      ).toBe(marker)
    })
  })

  describe('explicitly blocking parameter matching', () => {
    // Unknown parameters have no built fallback. The blocking matcher must
    // finish prerendering before rendering the request-specific continuation.

    // HTML matcher for unbuilt slugs: /blocking/[slug]
    // compute: 'blocking', response: 'empty' -> onMiss: 'sync'
    it('blockingly prerenders HTML on a miss caused by an unbuilt parameter', async () => {
      const path = '/blocking/unbuilt-html'
      const firstCaller = `document-${uuid()}`
      const firstDocument = await fetchDocument(path, { caller: firstCaller })
      expect(getCacheStatus(firstDocument.response)).toBe('MISS')
      expect(firstDocument.$('#caller').text()).toBe(`Caller: ${firstCaller}`)
      const marker = firstDocument.$('#prerender-id').text()
      expect(marker).toMatch(uuidPattern)

      // Blocking must give the first caller the same prerender as later callers.
      const secondCaller = `document-${uuid()}`
      const secondDocument = await fetchDocument(path, { caller: secondCaller })
      expect(secondDocument.$('#caller').text()).toBe(`Caller: ${secondCaller}`)
      expect(secondDocument.$('#prerender-id').text()).toBe(marker)
    })

    // RSC matcher for unbuilt slugs: /blocking/[slug].rsc
    // compute: 'blocking', response: 'empty' -> onMiss: 'sync'
    it('blockingly prerenders RSC on a miss caused by an unbuilt parameter', async () => {
      const path = '/blocking/unbuilt-navigation'
      const firstCaller = `navigation-${uuid()}`
      await using firstBrowser = await createBrowser(path, {
        caller: firstCaller,
      })
      await firstBrowser.act(
        () => firstBrowser.page.locator(`a[href="${path}"]`).click(),
        { includes: `Caller: ${firstCaller}` }
      )
      expect(getCacheStatus(findNavigationResponse(firstBrowser))).toBe('MISS')
      expect(await firstBrowser.page.locator('#caller').innerText()).toBe(
        `Caller: ${firstCaller}`
      )
      const marker = await firstBrowser.page
        .locator('#prerender-id')
        .innerText()
      expect(marker).toMatch(uuidPattern)

      // Resuming the shared prerender must still render each caller's own cookie.
      const secondCaller = `navigation-${uuid()}`
      await using secondBrowser = await createBrowser(path, {
        caller: secondCaller,
      })
      await secondBrowser.act(
        () => secondBrowser.page.locator(`a[href="${path}"]`).click(),
        { includes: `Caller: ${secondCaller}` }
      )
      expect(await secondBrowser.page.locator('#caller').innerText()).toBe(
        `Caller: ${secondCaller}`
      )
      expect(
        await secondBrowser.page.locator('#prerender-id').innerText()
      ).toBe(marker)
    })
  })

  describe('cache hit - pages without server continuations', () => {
    // Sanity check -- if it's not a cache miss, it should continue to serve build-time prerenders

    it('serves built HTML for a fully static page', async () => {
      const path = '/static/built-html'
      const document = await fetchDocument(path)

      const marker = document.$('#prerender-id').text()
      expect(marker).toMatch(uuidPattern)
      expect(document.$('#prerender-id').attr('data-phase')).toBe('build')
      expect(getCacheStatus(document.response)).toBe('PRERENDER')

      // We're serving a static prerender, so the prerender marker should stay
      // the same across requests.
      expect((await fetchDocument(path)).$('#prerender-id').text()).toBe(marker)
    })

    it('serves built HTML for a page with a client-only Suspense boundary', async () => {
      const path = '/incomplete-html-complete-rsc/built-html'
      const document = await fetchDocument(path)

      const marker = document.$('#prerender-id').text()
      expect(marker).toMatch(uuidPattern)
      expect(document.$('#prerender-id').attr('data-phase')).toBe('build')
      expect(getCacheStatus(document.response)).toBe('PRERENDER')
      expect(document.$('#client-fallback').text()).toBe('Loading client')

      // We're serving a static prerender, so the prerender marker should stay
      // the same across requests.
      expect((await fetchDocument(path)).$('#prerender-id').text()).toBe(marker)
    })

    it('serves complete built RSC for a fully static page', async () => {
      const path = '/static/built-navigation'
      await using browser = await createBrowser(path)
      // The navigation must reuse the build-time marker also served by HTML.
      await browser.act(
        () => browser.page.locator(`a[href="${path}"]`).click(),
        { includes: 'prerender-id' }
      )
      expect(
        await browser.page.locator('#prerender-id').getAttribute('data-phase')
      ).toBe('build')
      const marker = await browser.page.locator('#prerender-id').innerText()
      expect(marker).toMatch(uuidPattern)
      // We're serving a static prerender, so the prerender marker should stay
      // the same across requests.
      expect((await fetchDocument(path)).$('#prerender-id').text()).toBe(marker)
    })

    it('serves complete built RSC for a page with a client-only Suspense boundary', async () => {
      const path = '/incomplete-html-complete-rsc/built-navigation'
      await using browser = await createBrowser(path)
      // useSearchParams leaves HTML pending, but the RSC payload is complete.
      // We don't need a resume request, the hole will be filled when rendering in the browser.
      await browser.act(
        () => browser.page.locator(`a[href="${path}"]`).click(),
        { includes: 'prerender-id' }
      )
      expect(
        await browser.page.locator('#prerender-id').getAttribute('data-phase')
      ).toBe('build')
      const marker = await browser.page.locator('#prerender-id').innerText()
      expect(marker).toMatch(uuidPattern)

      // We're serving a static prerender, so the prerender marker should stay
      // the same across requests.
      expect((await fetchDocument(path)).$('#prerender-id').text()).toBe(marker)
      expect(await browser.page.locator('#client').innerText()).toBe(
        'Query: null'
      )
    })
  })

  describe('cache hit - pages with server continuations', () => {
    // Sanity check -- if it's not a cache miss, it should continue to resume build-time prerenders

    // These parameters are included in generateStaticParams, so a built shell
    // exists even with an explicitly blocking matcher. Reuse that shell while
    // rendering the cookie-dependent continuation separately for each caller.
    it.each([
      {
        description: 'a partial page with request-time content',
        path: '/partial/built-html',
      },
      {
        description: 'a known parameter with explicitly blocking matching',
        path: '/blocking/built-html',
      },
    ])('resumes built HTML for $description', async ({ path }) => {
      const firstCaller = `document-${uuid()}`
      const secondCaller = `document-${uuid()}`
      const documents = await Promise.all([
        fetchDocument(path, { caller: firstCaller }),
        fetchDocument(path, { caller: secondCaller }),
      ])
      // Both callers must share the built shell's marker, while each resumed
      // response contains its own cookie value.
      for (const [index, document] of documents.entries()) {
        expect(document.$('#prerender-id').text()).toMatch(uuidPattern)
        expect(document.$('#prerender-id').attr('data-phase')).toBe('build')
        // A concurrent caller may populate the CDN cache from the built shell:
        // the cold lookup reports PRERENDER, while the warmed lookup reports HIT.
        // The build-phase marker verifies the shell's origin in either case.
        expect(['PRERENDER', 'HIT']).toContain(
          getCacheStatus(document.response)
        )
        expect(document.$('#caller').text()).toBe(
          'Caller: ' + [firstCaller, secondCaller][index]
        )
      }
      expect(documents[0].$('#prerender-id').text()).toBe(
        documents[1].$('#prerender-id').text()
      )
    })
  })

  describe('outputs without an onMiss policy', () => {
    // Vercel serves packaged segment fallbacks directly. Route Handlers and
    // Pages Router routes generate and cache missing parameter values without
    // an onMiss policy.

    it('serves built unclassified segments through a real prefetch', async () => {
      const path = '/static/built-prefetch'
      const caller = `prefetch-${uuid()}`
      await using browser = await createBrowser(path, { caller })
      // Prefetch the built segments, then navigate without another request.
      // The displayed marker must match the build-time HTML.
      await browser.act(
        () =>
          browser.page.locator(`input[data-link-accordion="${path}"]`).click(),
        { includes: 'prerender-id' }
      )
      await browser.act(
        () => browser.page.locator(`a[href="${path}"]`).click(),
        'no-requests'
      )
      expect(
        browser.responses.some(
          (response) =>
            response.request().headers()['next-router-segment-prefetch'] !==
              undefined && getCacheStatus(response) === 'PRERENDER'
        )
      ).toBe(true)
      expect(
        await browser.page.locator('#prerender-id').getAttribute('data-phase')
      ).toBe('build')
      const marker = await browser.page.locator('#prerender-id').innerText()
      expect(marker).toMatch(uuidPattern)
      // We're serving a static prerender, so the prerender marker should stay
      // the same across requests.
      expect((await fetchDocument(path)).$('#prerender-id').text()).toBe(marker)
    })

    it('caches the result of an unclassified Route Handler miss', async () => {
      const response = await next.fetch('/route/unbuilt')
      // The miss must execute the handler at runtime for this slug; later cache
      // hits must reuse its generated JSON.
      expect(response.status).toBe(200)
      expect(getCacheStatus(response)).toBe('MISS')
      const result = await response.json()
      expect(result).toEqual({
        generation: expect.any(String),
        phase: 'runtime',
        slug: 'unbuilt',
      })
      // The proxy can serve another MISS before the generated response becomes
      // visible in the cache.
      await retry(async () => {
        const repeat = await next.fetch('/route/unbuilt')
        expect(repeat.status).toBe(200)
        expect(await repeat.json()).toEqual(result)
        expect(getCacheStatus(repeat)).toBe('HIT')
      })
    })

    it('caches unclassified Pages data for an unbuilt parameter and handles notFound', async () => {
      const path = '/pages/unbuilt'
      const response = await next.fetch(
        `/_next/data/${next.buildId}${path}.json`
      )
      // A JSON miss must generate data and HTML with the same generation.
      // A notFound result must produce a 404 for both representations.
      expect(response.status).toBe(200)
      expect(getCacheStatus(response)).toBe('MISS')
      const data = await response.json()
      expect(data.pageProps).toEqual({
        generation: expect.any(String),
        phase: 'runtime',
      })
      expect((await fetchDocument(path)).$('#generation').text()).toBe(
        data.pageProps.generation
      )
      for (const pathname of [
        '/pages/missing',
        `/_next/data/${next.buildId}/pages/missing.json`,
      ]) {
        const missing = await next.fetch(pathname)
        expect(missing.status).toBe(404)
      }
    })
  })
})
