import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import type * as Playwright from 'playwright'
import { nextTestSetup } from 'e2e-utils'
import { assertNoConsoleErrors, retry } from 'next-test-utils'
import { createRouterAct } from 'router-act'

function rawGet(
  baseUrl: string,
  reqPath: string,
  headers: Record<string, string> = {}
): Promise<{
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(reqPath, baseUrl)
    const req = http.request(
      {
        host: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        )
      }
    )
    req.on('error', reject)
    req.end()
  })
}

function extractToken(html: string): string | undefined {
  const match = html.match(/<p id="token">([^<]+)<\/p>/)
  return match?.[1]
}

describe('router-server-fast-path', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    // Turbopack test mode injects NEXT_DEPLOYMENT_ID by default, which adds
    // onMatchHeaders and disables router-server's fast path entirely.
    disableAutoSkewProtection: true,
  })

  beforeAll(async () => {
    await next.build()
    await next.start({ skipBuild: true })
  })

  afterAll(async () => {
    await next.stop()
  })

  it('ignores nxtP query parameters on cold-start direct App Route requests', async () => {
    const item = await next.fetch('/api/items/42?nxtPid=999')
    expect(item.status).toBe(200)
    expect(await item.json()).toEqual({ id: '42' })

    const catchAll = await next.fetch(
      '/api/items/42/details?nxtPparts=spoofed&q=a'
    )
    expect(catchAll.status).toBe(200)
    expect(await catchAll.json()).toMatchObject({
      parts: ['items', '42', 'details'],
      query: ['a'],
    })
  })

  it('keeps public assets with unencoded RFC 3986 characters ahead of dynamic App Routes', async () => {
    const plus = await next.fetch('/api/foo+bar.txt')
    expect(plus.status).toBe(200)
    expect((await plus.text()).trim()).toBe('public-plus')

    const at = await next.fetch('/api/@handle.json')
    expect(at.status).toBe(200)
    expect(await at.json()).toEqual({ public: true })
  })

  it('keeps the first filesystem match, even when only a later handler could run directly', async () => {
    const page = await next.fetch('/api/items/featured/42')
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('<p id="featured">42</p>')

    const summary = await next.fetch('/api/items/summary?q=a&q=b')
    expect(await summary.json()).toEqual({ summary: ['a', 'b'] })

    const item = await next.fetch('/api/items/42')
    expect(await item.json()).toEqual({ id: '42' })

    const encodedPage = await next.fetch('/encoded/100%25')
    expect(encodedPage.status).toBe(200)
    expect(await encodedPage.text()).toContain('<p id="slug">100%25</p>')

    const dynamicMeta = await next.fetch('/dynamic-meta/-/icon.svg?v=1')
    expect(dynamicMeta.status).toBe(200)
    expect(await dynamicMeta.text()).toContain('<svg')
  })

  it('passes catch-all params, query and forwarded headers to the selected handler', async () => {
    const response = await next.fetch('/api/items/42/details?q=a&q=b', {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'example.org',
      },
    })
    expect(await response.json()).toEqual({
      parts: ['items', '42', 'details'],
      query: ['a', 'b'],
      protocol: 'https:',
      forwardedHost: 'example.org',
    })

    const directDefault = await next.fetch('/api/items/42/details')
    const resolvedDefault = await next.fetch('/api/items/%34%32/details')
    expect(await directDefault.json()).toEqual(await resolvedDefault.json())
  })

  it('matches params and Vary on direct and normally resolved requests', async () => {
    // Percent-encoding forces the ordinary resolver for the same segment.
    const direct = await next.fetch('/api/items/_NEXTSEP_42')
    const resolved = await next.fetch('/api/items/%5FNEXTSEP_42')
    expect(direct.status).toBe(200)
    expect(resolved.status).toBe(200)
    expect(await direct.json()).toEqual(await resolved.json())
    expect(direct.headers.get('vary')).toContain('rsc')
    expect(direct.headers.get('vary')).toBe(resolved.headers.get('vary'))

    const encoded = await next.fetch('/api/items/a%20b')
    expect(await encoded.json()).toEqual({ id: 'a b' })
  })

  it('serves static App Pages and public assets and honors revalidation across server restart', async () => {
    // Public static asset fast path (GET, HEAD, 304, and mutable refresh)
    const asset1 = await rawGet(next.url, '/hello.txt')
    expect(asset1.status).toBe(200)
    expect(asset1.body.trim()).toBe('hello-public-v1')
    expect(asset1.headers.etag).toBeTruthy()

    const asset304 = await rawGet(next.url, '/hello.txt', {
      'if-none-match': asset1.headers.etag!,
    })
    expect(asset304.status).toBe(304)
    expect(asset304.headers.etag).toBe(asset1.headers.etag)
    expect(asset304.headers['cache-control']).toBe('public, max-age=0')
    expect(asset304.headers['last-modified']).toBe(
      asset1.headers['last-modified']
    )

    // Matching ETag combined with an older If-Modified-Since returns 200 to
    // match `send`/`fresh`, while a non-`no-cache` Cache-Control token stays 304.
    const assetCombined = await rawGet(next.url, '/hello.txt', {
      'if-none-match': asset1.headers.etag!,
      'if-modified-since': 'Sat, 01 Jan 2000 00:00:00 GMT',
    })
    expect(assetCombined.status).toBe(200)
    expect(assetCombined.body.trim()).toBe('hello-public-v1')

    const assetCustomCacheControl = await rawGet(next.url, '/hello.txt', {
      'if-none-match': asset1.headers.etag!,
      'cache-control': 'x-no-cache-test',
    })
    expect(assetCustomCacheControl.status).toBe(304)

    const publicFile = path.join(next.testDir, 'public', 'hello.txt')
    await fs.writeFile(publicFile, 'hello-public-v2\n')
    const future = new Date(Date.now() + 5000)
    await fs.utimes(publicFile, future, future)

    const assetUpdated = await rawGet(next.url, '/hello.txt', {
      'if-none-match': asset1.headers.etag!,
    })
    expect(assetUpdated.status).toBe(200)
    expect(assetUpdated.body.trim()).toBe('hello-public-v2')
    expect(assetUpdated.headers.etag).not.toBe(asset1.headers.etag)

    // Static App Page fast path (GET, HEAD, 304)
    const initial = await rawGet(next.url, '/static-page')
    expect(initial.status).toBe(200)
    expect(initial.headers['x-nextjs-cache']).toBe('HIT')
    expect(initial.headers.etag).toBeTruthy()
    const initialToken = extractToken(initial.body)
    expect(initialToken).toBeTruthy()

    const buildMeta = JSON.parse(
      await fs.readFile(
        path.join(next.testDir, '.next', 'server', 'app', 'static-page.meta'),
        'utf8'
      )
    ) as { routeCache: { key: string } }
    const getPromotedHtmlPath = async () =>
      path.join(
        next.testDir,
        await next.getRuntimeCacheFilePath(buildMeta.routeCache.key, '.html')
      )

    type ObservedRscResponse = {
      status: number
      url: string
      reqHeaders: Record<string, string>
      resHeaders: Record<string, string>
    }

    async function verifyPrefetchedLinkNavigation(
      expectedToken: string,
      opts: { expectFastPath: boolean }
    ) {
      let page!: Playwright.Page
      const observed: ObservedRscResponse[] = []
      const browser = await next.browser('/nav-hub', {
        beforePageLoad(p: Playwright.Page) {
          page = p
          p.on('response', (response) => {
            const request = response.request()
            const reqHeaders = request.headers()
            if (
              new URL(request.url()).pathname === '/static-page' &&
              reqHeaders.rsc === '1'
            ) {
              observed.push({
                status: response.status(),
                url: request.url(),
                reqHeaders,
                resHeaders: response.headers(),
              })
            }
          })
        },
      })
      try {
        const act = createRouterAct(page)
        await act(
          async () => {
            await browser
              .elementByCss('input[data-link-accordion="static-prefetch"]')
              .click()
          },
          { includes: expectedToken }
        )

        const segmentResponses = observed.filter(
          (entry) =>
            entry.reqHeaders['next-router-prefetch'] === '1' &&
            typeof entry.reqHeaders['next-router-segment-prefetch'] === 'string'
        )
        expect(segmentResponses.length).toBeGreaterThan(0)
        for (const entry of segmentResponses) {
          expect(entry.status).toBe(200)
          expect(entry.resHeaders['content-type']).toBe('text/x-component')
          expect(entry.resHeaders['x-nextjs-postponed']).toBe('2')
          expect(entry.resHeaders['x-nextjs-cache']).toBe('HIT')
          expect(entry.resHeaders['x-nextjs-prerender']).toBe('1')
          expect(entry.resHeaders['x-powered-by']).toBeUndefined()
          if (
            opts.expectFastPath &&
            entry.reqHeaders['next-router-segment-prefetch'] === '/_tree'
          ) {
            expect(entry.resHeaders['content-length']).toBeTruthy()
          }
        }

        // Clicking the prefetched Link must consume the cached segment
        // responses with zero additional server requests.
        await act(async () => {
          await browser.elementByCss('a[href="/static-page"]').click()
        }, 'no-requests')

        expect(await browser.elementById('token').text()).toBe(expectedToken)
        await assertNoConsoleErrors(browser)
      } finally {
        await browser.close()
      }
    }

    async function verifyDirectLinkNavigation(
      expectedToken: string,
      opts: { expectFastPath: boolean }
    ) {
      let page!: Playwright.Page
      const observed: ObservedRscResponse[] = []
      const browser = await next.browser('/nav-hub', {
        beforePageLoad(p: Playwright.Page) {
          page = p
          p.on('response', (response) => {
            const request = response.request()
            const reqHeaders = request.headers()
            if (
              new URL(request.url()).pathname === '/static-page' &&
              reqHeaders.rsc === '1'
            ) {
              observed.push({
                status: response.status(),
                url: request.url(),
                reqHeaders,
                resHeaders: response.headers(),
              })
            }
          })
        },
      })
      try {
        const act = createRouterAct(page)
        await act(
          async () => {
            await browser
              .elementByCss('input[data-link-accordion="static-direct"]')
              .click()
            await browser.elementByCss('a[href="/static-page?tab=1"]').click()
          },
          { includes: expectedToken }
        )

        const navResponses = observed.filter(
          (entry) =>
            entry.reqHeaders['next-router-prefetch'] === undefined &&
            typeof entry.reqHeaders['next-router-state-tree'] === 'string'
        )
        expect(navResponses.length).toBeGreaterThan(0)
        for (const entry of navResponses) {
          expect(entry.status).toBe(200)
          expect(new URL(entry.url).searchParams.get('tab')).toBe('1')
          expect(entry.resHeaders['content-type']).toBe('text/x-component')
          expect(entry.resHeaders['x-nextjs-cache']).toBe('HIT')
          expect(entry.resHeaders['x-powered-by']).toBeUndefined()
          if (opts.expectFastPath) {
            expect(entry.resHeaders['x-nextjs-prerender']).toBe('1')
          } else {
            expect(entry.resHeaders['x-nextjs-prerender']).toBeTruthy()
          }
        }

        expect(await browser.elementById('token').text()).toBe(expectedToken)
        await assertNoConsoleErrors(browser)
      } finally {
        await browser.close()
      }
    }

    // Exercise both default segment-prefetched Link navigation and non-prefetched
    // Link navigation through the real client router before any fallback request.
    // Neither flow should hit FileSystemCache or promote the build seed.
    await verifyPrefetchedLinkNavigation('build-v1', { expectFastPath: true })
    await verifyDirectLinkNavigation('build-v1', { expectFastPath: true })
    await expect(getPromotedHtmlPath().then(fs.access)).rejects.toThrow()

    // Non-router HTTP protocol edge cases (missing/bad _rsc 307 redirect,
    // non-'1' RSC header HTML fallback, HEAD)
    const missingRscParam = await rawGet(next.url, '/static-page', { rsc: '1' })
    expect(missingRscParam.status).toBe(307)
    expect(missingRscParam.headers.location).toBe('/static-page?_rsc')

    const badRscParam = await rawGet(next.url, '/static-page?_rsc=invalid', {
      rsc: '1',
    })
    expect(badRscParam.status).toBe(307)
    expect(badRscParam.headers.location).toBe('/static-page?_rsc')

    const headRsc = await next.fetch('/static-page?_rsc', {
      method: 'HEAD',
      headers: { rsc: '1' },
    })
    expect(headRsc.status).toBe(200)
    expect(headRsc.headers.get('content-type')).toBe('text/x-component')

    const nonRsc = await rawGet(next.url, '/static-page?_rsc', { rsc: '0' })
    expect(nonRsc.status).toBe(200)
    expect(nonRsc.headers['content-type']).toContain('text/html')

    const headRes = await next.fetch('/static-page', { method: 'HEAD' })
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('etag')).toBe(initial.headers.etag)

    const page304 = await rawGet(next.url, '/static-page', {
      'if-none-match': initial.headers.etag!,
    })
    expect(page304.status).toBe(304)

    const pageCombined = await rawGet(next.url, '/static-page', {
      'if-none-match': initial.headers.etag!,
      'if-modified-since': 'Sat, 01 Jan 2000 00:00:00 GMT',
    })
    expect(pageCombined.status).toBe(200)
    expect(extractToken(pageCombined.body)).toBe('build-v1')

    const pageCustomCacheControl = await rawGet(next.url, '/static-page', {
      'if-none-match': initial.headers.etag!,
      'cache-control': 'x-no-cache-test',
    })
    expect(pageCustomCacheControl.status).toBe(304)

    // A read-only query-string HTML request bypasses the fast path and promotes
    // the build seed into .next/server/route-cache. Restarting next start must
    // keep indexing /static-page on the fast path instead of mistaking that
    // promoted copy for an on-demand revalidation override.
    const promoteRes = await rawGet(next.url, '/static-page?promote=1')
    expect(promoteRes.status).toBe(200)

    const promotedHtmlPath = await getPromotedHtmlPath()
    const promotedHtml = await fs.readFile(promotedHtmlPath, 'utf8')
    expect(extractToken(promotedHtml)).toBe('build-v1')

    // Promote only the shorter path. Its build file is index/index/a.html,
    // which must not be mistaken for the longer URL's build file on restart.
    const shorter = await rawGet(next.url, '/index/a?promote=1')
    expect(extractToken(shorter.body)).toBe('a:build-v1')

    await next.stop()
    await next.start({ skipBuild: true })

    // `next start` prints Ready before `initialize()` completes; wait for one
    // unrelated request so `buildProductionStaticRouteIndex` has finished before
    // mutating the promoted route-cache file to distinguish fast vs fallback.
    expect((await rawGet(next.url, '/hello.txt')).status).toBe(200)

    // Verify the restarted server actually serves /static-page from the
    // pre-indexed build file rather than falling back to FileSystemCache's
    // promoted route-cache copy.
    await fs.writeFile(
      promotedHtmlPath,
      promotedHtml.replace('build-v1', 'route-cache-fallback')
    )
    try {
      const afterSeedRestart = await rawGet(next.url, '/static-page')
      expect(afterSeedRestart.status).toBe(200)
      expect(extractToken(afterSeedRestart.body)).toBe('build-v1')
      expect(afterSeedRestart.headers.etag).toBe(initial.headers.etag)
    } finally {
      await fs.writeFile(promotedHtmlPath, promotedHtml)
    }

    const longer = await rawGet(next.url, '/index/index/a')
    expect(extractToken(longer.body)).toBe('index/a:build-v1')

    // On-demand revalidatePath invalidates the fast static route index for HTML, RSC, and segments
    expect(initialToken).toBe('build-v1')
    await fs.writeFile(path.join(next.testDir, 'token.txt'), 'regenerated-v2\n')
    const revalRes = await next.fetch('/api/revalidate', { method: 'POST' })
    expect(revalRes.status).toBe(200)

    let regeneratedToken: string | undefined
    let regeneratedEtag: string | undefined
    await retry(async () => {
      const res = await rawGet(next.url, '/static-page')
      expect(res.status).toBe(200)
      const tok = extractToken(res.body)
      expect(tok).toBe('regenerated-v2')
      regeneratedToken = tok
      regeneratedEtag = res.headers.etag
    })
    expect(regeneratedEtag).not.toBe(initial.headers.etag)
    await retry(async () => {
      const res = await rawGet(next.url, '/index/index/a')
      expect(extractToken(res.body)).toBe('index/a:regenerated-v2')
    })

    await verifyPrefetchedLinkNavigation('regenerated-v2', {
      expectFastPath: false,
    })
    await verifyDirectLinkNavigation('regenerated-v2', {
      expectFastPath: false,
    })

    // Restarting next start against the same .next directory must keep serving
    // the persisted regenerated response instead of reinstating the stale build seed.
    await next.stop()
    await next.start({ skipBuild: true })

    const afterRestart = await rawGet(next.url, '/static-page')
    expect(afterRestart.status).toBe(200)
    expect(extractToken(afterRestart.body)).toBe(regeneratedToken)
    expect(afterRestart.headers.etag).toBe(regeneratedEtag)
    await verifyPrefetchedLinkNavigation('regenerated-v2', {
      expectFastPath: false,
    })
    await verifyDirectLinkNavigation('regenerated-v2', {
      expectFastPath: false,
    })

    const longerAfterRestart = await rawGet(next.url, '/index/index/a')
    expect(extractToken(longerAfterRestart.body)).toBe('index/a:regenerated-v2')
  })
})
