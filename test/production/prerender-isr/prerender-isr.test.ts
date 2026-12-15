import fs from 'fs-extra'
import cheerio from 'cheerio'
import { join } from 'path'
import { RouteKind } from 'next/dist/server/route-kind'
import {
  fetchViaHTTP,
  getCacheHeader,
  renderViaHTTP,
  retry,
  waitFor,
} from 'next-test-utils'
import {
  setupPrerender,
  revalidationTests,
  finalLogTests,
} from '../../e2e/prerender-utils'

describe('Prerender', () => {
  const { next } = setupPrerender()

  async function waitForCacheWrite(
    prerenderPath = '',
    timeBeforeRevalidateMilliseconds,
    retries = 30
  ) {
    for (let i = 0; i < retries; i++) {
      const lastRetry = i === retries - 1
      const jsonPath = join(
        next.testDir,
        next.getPrerenderFilePath(prerenderPath, '.html', {
          router: 'pages',
          route: {
            kind: RouteKind.PAGES,
            sourceRoute: '/blocking-fallback/[slug]',
          },
        })
      )
      try {
        const jsonStats = await fs.stat(jsonPath)
        const jsonLastModified = jsonStats.mtime.getTime()

        if (timeBeforeRevalidateMilliseconds <= jsonLastModified) {
          break
        }
        throw new Error(
          `revalidate cache not past ${timeBeforeRevalidateMilliseconds} received time ${jsonLastModified}`
        )
      } catch (err) {
        if (lastRetry) {
          throw err
        }
      }
      await waitFor(500)
    }
  }

  revalidationTests(next)

  // This test is disabled in deployed environments because the initial on-demand revalidate call
  // is not actually producing a new response, until it's called for a second time
  // Rather than retrying just to fix the test, we need to investigate what might
  // be causing this behavior in a deployed environment.
  it('should handle on-demand revalidate for fallback: blocking', async () => {
    const res = await fetchViaHTTP(next.url, '/blocking-fallback/test-manual-1')

    const html = await res.text()
    const $ = cheerio.load(html)
    const initialTime = $('#time').text()

    expect(getCacheHeader(res)).toMatch(/MISS/)
    expect($('p').text()).toMatch(/Post:.*?test-manual-1/)

    // we use retry here as the cache might still be
    // writing to disk even after the above request has finished
    await retry(async () => {
      const res2 = await fetchViaHTTP(
        next.url,
        '/blocking-fallback/test-manual-1'
      )
      const html2 = await res2.text()
      const $2 = cheerio.load(html2)

      expect(getCacheHeader(res2)).toMatch(/(HIT|STALE)/)
      expect(initialTime).toBe($2('#time').text())
    })

    const res3 = await fetchViaHTTP(
      next.url,
      '/api/manual-revalidate',
      {
        pathname: '/blocking-fallback/test-manual-1',
      },
      { redirect: 'manual' }
    )

    expect(res3.status).toBe(200)
    const revalidateData = await res3.json()
    expect(revalidateData.revalidated).toBe(true)

    await retry(async () => {
      const res4 = await fetchViaHTTP(
        next.url,
        '/blocking-fallback/test-manual-1'
      )
      const html4 = await res4.text()
      const $4 = cheerio.load(html4)

      expect($4('#time').text()).not.toBe(initialTime)
      expect(getCacheHeader(res4)).toMatch(/(HIT|STALE)/)
    })
  })

  it('should automatically reset cache TTL when an error occurs and build cache was available', async () => {
    await next.patchFile('error.txt', 'yes', async () => {
      await waitFor(2000)

      for (let i = 0; i < 5; i++) {
        const res = await fetchViaHTTP(
          next.url,
          '/blocking-fallback/test-errors-1'
        )
        expect(res.status).toBe(200)
      }

      return retry(async () => {
        expect(next.cliOutput).toMatch(
          /throwing error for \/blocking-fallback\/test-errors-1/
        )
      })
    })
  })

  it('should automatically reset cache TTL when an error occurs and runtime cache was available', async () => {
    const res = await fetchViaHTTP(next.url, '/blocking-fallback/test-errors-2')

    expect(res.status).toBe(200)
    await waitFor(2000)

    await next.patchFile('error.txt', 'yes', async () => {
      for (let i = 0; i < 5; i++) {
        const res = await fetchViaHTTP(
          next.url,
          '/blocking-fallback/test-errors-2'
        )
        expect(res.status).toBe(200)
      }

      return retry(async () => {
        expect(next.cliOutput).toMatch(
          /throwing error for \/blocking-fallback\/test-errors-2/
        )
      })
    })
  })

  it('should not on-demand revalidate for fallback: blocking with onlyGenerated if not generated', async () => {
    const res = await fetchViaHTTP(
      next.url,
      '/api/manual-revalidate',
      {
        pathname: '/blocking-fallback/test-if-generated-1',
        onlyGenerated: '1',
      },
      { redirect: 'manual' }
    )

    expect(res.status).toBe(200)
    const revalidateData = await res.json()
    expect(revalidateData.revalidated).toBe(true)

    expect(next.cliOutput).not.toContain(`getStaticProps test-if-generated-1`)

    const res2 = await fetchViaHTTP(
      next.url,
      '/blocking-fallback/test-if-generated-1'
    )
    expect(res2.headers.get('x-nextjs-cache')).toMatch(/(MISS)/)
    expect(next.cliOutput).toContain(`getStaticProps test-if-generated-1`)
  })

  it('should on-demand revalidate for fallback: blocking with onlyGenerated if generated', async () => {
    const beforeRevalidate = Date.now()
    const res = await fetchViaHTTP(
      next.url,
      '/blocking-fallback/test-if-generated-2'
    )
    await waitForCacheWrite(
      '/blocking-fallback/test-if-generated-2',
      beforeRevalidate
    )
    const html = await res.text()
    const $ = cheerio.load(html)
    const initialTime = $('#time').text()
    expect($('p').text()).toMatch(/Post:.*?test-if-generated-2/)
    expect(res.headers.get('x-nextjs-cache')).toMatch(/MISS/)

    await retry(async () => {
      const res2 = await fetchViaHTTP(
        next.url,
        '/blocking-fallback/test-if-generated-2'
      )
      const html2 = await res2.text()
      const $2 = cheerio.load(html2)

      expect(initialTime).toBe($2('#time').text())
      expect(res2.headers.get('x-nextjs-cache')).toMatch(/(HIT|STALE)/)
    })

    const res3 = await fetchViaHTTP(
      next.url,
      '/api/manual-revalidate',
      {
        pathname: '/blocking-fallback/test-if-generated-2',
        onlyGenerated: '1',
      },
      { redirect: 'manual' }
    )

    expect(res3.status).toBe(200)
    const revalidateData = await res3.json()
    expect(revalidateData.revalidated).toBe(true)

    await retry(async () => {
      const res4 = await fetchViaHTTP(
        next.url,
        '/blocking-fallback/test-if-generated-2'
      )
      const html4 = await res4.text()
      const $4 = cheerio.load(html4)
      expect($4('#time').text()).not.toBe(initialTime)
      expect(res4.headers.get('x-nextjs-cache')).toMatch(/(HIT|STALE)/)
    })
  })

  it('should on-demand revalidate for revalidate: false', async () => {
    const html = await renderViaHTTP(
      next.url,
      '/blocking-fallback-once/test-manual-1'
    )
    const $ = cheerio.load(html)
    const initialTime = $('#time').text()

    expect($('p').text()).toMatch(/Post:.*?test-manual-1/)

    const html2 = await renderViaHTTP(
      next.url,
      '/blocking-fallback-once/test-manual-1'
    )
    const $2 = cheerio.load(html2)

    expect(initialTime).toBe($2('#time').text())

    const res = await fetchViaHTTP(
      next.url,
      '/api/manual-revalidate',
      {
        pathname: '/blocking-fallback-once/test-manual-1',
      },
      { redirect: 'manual' }
    )

    expect(res.status).toBe(200)
    const revalidateData = await res.json()
    expect(revalidateData.revalidated).toBe(true)

    const html4 = await renderViaHTTP(
      next.url,
      '/blocking-fallback-once/test-manual-1'
    )
    const $4 = cheerio.load(html4)
    expect($4('#time').text()).not.toBe(initialTime)
  })

  it('should on-demand revalidate that returns notFound: true', async () => {
    const res = await fetchViaHTTP(
      next.url,
      '/blocking-fallback-once/404-on-manual-revalidate'
    )
    const html = await res.text()
    const $ = cheerio.load(html)
    const initialTime = $('#time').text()
    expect(res.headers.get('x-nextjs-cache')).toBe('HIT')

    expect($('p').text()).toMatch(/Post:.*?404-on-manual-revalidate/)

    const html2 = await renderViaHTTP(
      next.url,
      '/blocking-fallback-once/404-on-manual-revalidate'
    )
    const $2 = cheerio.load(html2)

    expect(initialTime).toBe($2('#time').text())

    const res2 = await fetchViaHTTP(
      next.url,
      '/api/manual-revalidate',
      {
        pathname: '/blocking-fallback-once/404-on-manual-revalidate',
      },
      { redirect: 'manual' }
    )
    expect(res2.status).toBe(200)
    const revalidateData = await res2.json()
    expect(revalidateData.revalidated).toBe(true)

    const res3 = await fetchViaHTTP(
      next.url,
      '/blocking-fallback-once/404-on-manual-revalidate'
    )
    expect(res3.status).toBe(404)
    expect(await res3.text()).toContain('This page could not be found')
    expect(res3.headers.get('x-nextjs-cache')).toBe('HIT')
  })

  it('should handle on-demand revalidate for fallback: false', async () => {
    const res = await fetchViaHTTP(next.url, '/catchall-explicit/test-manual-1')
    expect(res.status).toBe(404)

    // fallback: false pages should only manually revalidate
    // prerendered paths
    const res2 = await fetchViaHTTP(
      next.url,
      '/api/manual-revalidate',
      {
        pathname: '/catchall-explicity/test-manual-1',
      },
      { redirect: 'manual' }
    )

    expect(res2.status).toBe(200)
    const revalidateData = await res2.json()
    expect(revalidateData.revalidated).toBe(false)

    const res3 = await fetchViaHTTP(
      next.url,
      '/catchall-explicit/test-manual-1'
    )
    expect(res3.status).toBe(404)

    const res4 = await fetchViaHTTP(next.url, '/catchall-explicit/first')
    expect(res4.status).toBe(200)
    const html = await res4.text()
    const $ = cheerio.load(html)
    const initialTime = $('#time').text()

    const res5 = await fetchViaHTTP(
      next.url,
      '/api/manual-revalidate',
      {
        pathname: '/catchall-explicit/first',
      },
      { redirect: 'manual' }
    )
    expect(res5.status).toBe(200)
    expect((await res5.json()).revalidated).toBe(true)

    const res6 = await fetchViaHTTP(next.url, '/catchall-explicit/first')
    expect(res6.status).toBe(200)
    const html2 = await res6.text()
    const $2 = cheerio.load(html2)

    expect(initialTime).not.toBe($2('#time').text())
  })

  finalLogTests(next)
})
