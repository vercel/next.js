import { FileRef, isNextDeploy, nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import cheerio from 'cheerio'
import { check, fetchViaHTTP, renderViaHTTP, waitFor } from 'next-test-utils'

export function setupPrerender() {
  return nextTestSetup({
    files: {
      pages: new FileRef(join(__dirname, 'prerender/pages')),
      'world.txt': new FileRef(join(__dirname, 'prerender/world.txt')),
    },
    dependencies: {
      firebase: '7.14.5',
    },
    nextConfig: {
      async rewrites() {
        return [
          {
            source: '/some-rewrite/:item',
            destination: '/blog/post-:item',
          },
          {
            source: '/about',
            destination: '/lang/en/about',
          },
          {
            source: '/blocked-create',
            destination: '/blocking-fallback/blocked-create',
          },
        ]
      },
    },
    patchFileDelay: 500,
  })
}

type PrerenderInstance = ReturnType<typeof setupPrerender>['next']

export function revalidationTests(next: PrerenderInstance) {
  it('should handle revalidating HTML correctly', async () => {
    const route = '/blog/post-2/comment-2'
    const initialHtml = await renderViaHTTP(next.url, route)
    expect(initialHtml).toMatch(/Post:.*?post-2/)
    expect(initialHtml).toMatch(/Comment:.*?comment-2/)

    let newHtml = await renderViaHTTP(next.url, route)
    expect(newHtml).toMatch(/Post:.*?post-2/)
    expect(newHtml).toMatch(/Comment:.*?comment-2/)

    await waitFor(2 * 1000)
    await renderViaHTTP(next.url, route)

    await check(async () => {
      newHtml = await renderViaHTTP(next.url, route)
      return newHtml !== initialHtml ? 'success' : newHtml
    }, 'success')

    expect(newHtml === initialHtml).toBe(false)
    expect(newHtml).toMatch(/Post:.*?post-2/)
    expect(newHtml).toMatch(/Comment:.*?comment-2/)
  })

  it('should handle revalidating JSON correctly', async () => {
    const route = `/_next/data/${next.buildId}/blog/post-2/comment-3.json`
    const initialRes = await fetchViaHTTP(next.url, route)
    const initialJson = await initialRes.text()
    expect(initialRes.headers.get('Content-Length')).toBeDefined()
    expect(initialRes.headers.get('ETag')).toBeDefined()
    expect(initialJson).toMatch(/post-2/)
    expect(initialJson).toMatch(/comment-3/)

    let newJson = await renderViaHTTP(next.url, route)

    if (!isNextDeploy) {
      // we can't guarantee cache time on deploy
      expect(newJson).toBe(initialJson)
    }

    await waitFor(2 * 1000)
    await renderViaHTTP(next.url, route)

    await check(async () => {
      const newRes = await fetchViaHTTP(next.url, route)
      expect(newRes.headers.get('Content-Length')).toBeDefined()
      expect(newRes.headers.get('ETag')).toBeDefined()
      newJson = await newRes.text()
      return newJson !== initialJson ? 'success' : newJson
    }, 'success')

    expect(newJson === initialJson).toBe(false)
    expect(newJson).toMatch(/post-2/)
    expect(newJson).toMatch(/comment-3/)
  })

  it('should handle revalidating HTML correctly with blocking', async () => {
    const route = '/blocking-fallback/pewpew'
    const initialHtml = await renderViaHTTP(next.url, route)
    expect(initialHtml).toMatch(/Post:.*?pewpew/)

    let newHtml = await renderViaHTTP(next.url, route)

    if (!isNextDeploy) {
      // we can't guarantee the cache timing on deployment
      expect(newHtml).toBe(initialHtml)
    }
    await waitFor(2 * 1000)
    await renderViaHTTP(next.url, route)

    await check(async () => {
      newHtml = await renderViaHTTP(next.url, route)
      return newHtml !== initialHtml ? 'success' : newHtml
    }, 'success')

    expect(newHtml === initialHtml).toBe(false)
    expect(newHtml).toMatch(/Post:.*?pewpew/)
  })

  it('should handle revalidating JSON correctly with blocking', async () => {
    const route = `/_next/data/${next.buildId}/blocking-fallback/pewpewdata.json`
    const initialJson = await renderViaHTTP(next.url, route)
    expect(initialJson).toMatch(/pewpewdata/)

    let newJson = await renderViaHTTP(next.url, route)

    if (!isNextDeploy) {
      // we can't guarantee the cache on deploy
      expect(newJson).toBe(initialJson)
    }
    await waitFor(2 * 1000)
    await renderViaHTTP(next.url, route)

    await check(async () => {
      newJson = await renderViaHTTP(next.url, route)
      return newJson !== initialJson ? 'success' : newJson
    }, 'success')

    expect(newJson === initialJson).toBe(false)
    expect(newJson).toMatch(/pewpewdata/)
  })

  it('should handle revalidating HTML correctly with blocking and seed', async () => {
    const route = '/blocking-fallback/a'
    const initialRes = await fetchViaHTTP(next.url, route)
    const initialHtml = await initialRes.text()
    expect(initialRes.headers.get('Content-Length')).toBeDefined()
    expect(initialRes.headers.get('ETag')).toBeDefined()
    const $initial = cheerio.load(initialHtml)
    expect($initial('p').text()).toBe('Post: a')

    let newHtml = await renderViaHTTP(next.url, route)

    if (!isNextDeploy) {
      // we can't guarantee the cache time on deploy
      expect(newHtml).toBe(initialHtml)
    }

    await waitFor(2 * 1000)
    await renderViaHTTP(next.url, route)

    await check(async () => {
      const newRes = await fetchViaHTTP(next.url, route)
      expect(newRes.headers.get('Content-Length')).toBeDefined()
      expect(newRes.headers.get('ETag')).toBeDefined()
      newHtml = await newRes.text()
      return newHtml !== initialHtml ? 'success' : newHtml
    }, 'success')

    expect(newHtml === initialHtml).toBe(false)
    const $new = cheerio.load(newHtml)
    expect($new('p').text()).toBe('Post: a')
  })

  it('should handle revalidating JSON correctly with blocking and seed', async () => {
    const route = `/_next/data/${next.buildId}/blocking-fallback/b.json`
    const initialJson = await renderViaHTTP(next.url, route)
    expect(JSON.parse(initialJson)).toMatchObject({
      pageProps: { params: { slug: 'b' } },
    })

    let newJson = await renderViaHTTP(next.url, route)

    if (!isNextDeploy) {
      // we can't guarantee the cache time on deploy
      expect(newJson).toBe(initialJson)
    }
    await waitFor(2 * 1000)
    await renderViaHTTP(next.url, route)

    await check(async () => {
      newJson = await renderViaHTTP(next.url, route)
      return newJson !== initialJson ? 'success' : newJson
    }, 'success')

    expect(newJson === initialJson).toBe(false)
    expect(JSON.parse(newJson)).toMatchObject({
      pageProps: { params: { slug: 'b' } },
    })
  })
}

export function finalLogTests(next: PrerenderInstance) {
  // this should come very last
  it('should not fail to update incremental cache', async () => {
    await waitFor(1000)
    expect(next.cliOutput).not.toContain('Failed to update prerender cache')
  })

  it('should not have experimental undici warning', async () => {
    await waitFor(1000)
    expect(next.cliOutput).not.toContain('option is unnecessary in Node.js')
  })

  it('should not have attempted sending invalid payload', async () => {
    expect(next.cliOutput).not.toContain('argument entity must be string')
  })
}
