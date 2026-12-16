import { nextTestSetup } from 'e2e-utils'

describe('react-performance-track', () => {
  // false is the default when visiting pages as an ordinary user.
  // true is the default when having Chrome DevTools open.
  // Hardcoded for now since most of the actual behavior is not intended.
  const disableCache = false
  const extraHTTPHeaders = disableCache
    ? { 'Cache-Control': 'no-cache' }
    : undefined

  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should show setTimeout', async () => {
    const browser = await next.browser('/set-timeout', { extraHTTPHeaders })
    await browser.elementByCss('[data-react-server-requests-done]', {
      state: 'attached',
    })

    const track = await browser.eval('window.reactServerRequests.getSnapshot()')
    expect(track).toEqual(
      expect.arrayContaining([
        { name: '\u200bsetTimeout', properties: [] },
        { name: '\u200bsetTimeout', properties: [] },
      ])
    )
  })

  it('should show fetch', async () => {
    const browser = await next.browser('/fetch', { extraHTTPHeaders })
    await browser.elementByCss('[data-react-server-requests-done]', {
      state: 'attached',
    })

    const track = await browser.eval('window.reactServerRequests.getSnapshot()')
    expect(track).toEqual(
      expect.arrayContaining([
        {
          // React might decide to display the shorthand in round brackets differently.
          // Double check with React changes if a shorthand change is intended.
          name: '\u200bfetch (…/random)',
          properties: expect.arrayContaining([
            ['status', '200'],
            ['url', '"https://next-data-api-endpoint.vercel.app/api/random"'],
          ]),
        },
      ])
    )
  })

  // React's IO tracking does not consider setImmediate callbacks to be IO.
  // @gate sequentialTaskScheduling !== 'unstable_immediate'
  it('should show params', async () => {
    const browser = await next.browser('/params/next', { extraHTTPHeaders })
    await browser.elementByCss('[data-react-server-requests-done]', {
      state: 'attached',
    })

    const track = await browser.eval('window.reactServerRequests.getSnapshot()')
    expect(track).toEqual(
      expect.arrayContaining([
        {
          name: '\u200bparams [Prefetch]',
          properties: [],
        },
      ])
    )
  })

  // React's IO tracking does not consider setImmediate callbacks to be IO.
  // @gate sequentialTaskScheduling !== 'unstable_immediate'
  it('should show searchParams', async () => {
    const browser = await next.browser('/searchparams?slug=next', {
      extraHTTPHeaders,
    })
    await browser.elementByCss('[data-react-server-requests-done]', {
      state: 'attached',
    })

    const track = await browser.eval('window.reactServerRequests.getSnapshot()')
    expect(track).toEqual(
      expect.arrayContaining([
        {
          name: '\u200bsearchParams [Prefetch]',
          properties: [],
        },
      ])
    )
  })

  // React's IO tracking does not consider setImmediate callbacks to be IO.
  // @gate sequentialTaskScheduling !== 'unstable_immediate'
  it('should show cookies', async () => {
    const browser = await next.browser('/cookies', { extraHTTPHeaders })
    await browser.elementByCss('[data-react-server-requests-done]', {
      state: 'attached',
    })

    const track = await browser.eval('window.reactServerRequests.getSnapshot()')
    expect(track).toEqual(
      expect.arrayContaining([
        {
          name: '\u200bcookies [Prefetch]',
          properties: [],
        },
      ])
    )
  })

  it('should not record I/O for draftMode', async () => {
    const browser = await next.browser('/draftMode', { extraHTTPHeaders })
    await browser.elementByCss('[data-react-server-requests-done]', {
      state: 'attached',
    })

    // The browser's Server Requests track includes work from other components,
    // such as Next.js metadata. Flight's debug rows retain the component owner.
    const flight = await browser.eval(() => {
      const prefix = 'self.__next_f.push('
      return Array.from(document.scripts, ({ text }) => {
        if (!text.startsWith(prefix + '[1,')) {
          return ''
        }
        const [, chunk] = JSON.parse(text.slice(prefix.length, -1)) as [
          1,
          string,
        ]
        return chunk
      }).join('')
    })

    const rows = Array.from(
      flight.matchAll(/^([a-f0-9]+):([DJ]?)(\{.*\})$/gm),
      ([, id, tag, json]) => ({
        id,
        tag,
        info: JSON.parse(json) as {
          name?: string
          owner?: string
          awaited?: string
        },
      })
    )

    const page = rows.find(
      ({ tag, info }) => tag === '' && info.name === 'DraftModePage'
    )
    if (!page) {
      throw new Error('Missing Flight debug info for DraftModePage')
    }

    const requests = rows
      .filter(
        ({ tag, info }) =>
          info.owner === `$${page.id}` &&
          (tag === 'J' || (tag === 'D' && info.awaited !== undefined))
      )
      .map(({ info }) => info)
    expect(requests).toEqual([])
  })

  // React's IO tracking does not consider setImmediate callbacks to be IO.
  // @gate sequentialTaskScheduling !== 'unstable_immediate'
  it('should show headers', async () => {
    const browser = await next.browser('/headers', { extraHTTPHeaders })
    await browser.elementByCss('[data-react-server-requests-done]', {
      state: 'attached',
    })

    const track = await browser.eval('window.reactServerRequests.getSnapshot()')
    expect(track).toEqual(
      expect.arrayContaining([
        {
          name: '\u200bheaders [Prefetch]',
          properties: [],
        },
      ])
    )
  })
})
