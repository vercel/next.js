import { nextTestSetup } from 'e2e-utils'
import cheerio from 'cheerio'

describe('client-chunk-script-hints-after-async', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: __dirname,
  })

  async function getScriptSrcs(gap?: 'immediate' | 'timeout') {
    const response = await next.fetch('/with-gap', {
      headers: gap ? { 'x-test-gap': gap } : {},
    })
    expect(response.status).toBe(200)

    const $ = cheerio.load(await response.text())
    expect($('#layout-client').text()).toBe('layout client component')

    return (
      $('script[src]')
        .toArray()
        // Some scripts get a query, such as a cache-busting one in development.
        .map((element) => $(element).attr('src')!.replace(/\?.*$/, ''))
        .sort()
    )
  }

  // The layout renders a client component after reading the request headers.
  // The chunk of that component gets a script tag in the server HTML, so that
  // the browser can fetch it before the bootstrap scripts have run. Waiting
  // for a macrotask first must not change that.
  it.each(['immediate', 'timeout'] as const)(
    'should emit the same script tags when a layout awaits a macrotask (%s) before rendering a client component',
    async (gap) => {
      const withoutGap = await getScriptSrcs()
      const withGap = await getScriptSrcs(gap)

      // Turbopack doesn't recreate the original folder structure for the
      // output chunks, so the chunk can only be told apart by name with
      // webpack. Turbopack builds also list the scripts of a segment in the
      // client reference manifest, and Next.js renders their tags from there.
      // With webpack the tag comes from a hint that React emits while the
      // server render reads the RSC payload.
      if (!isTurbopack) {
        const layoutChunk = expect.stringContaining('/app/with-gap/layout')
        expect(withoutGap).toContainEqual(layoutChunk)
        expect(withGap).toContainEqual(layoutChunk)
      }

      expect(withGap).toEqual(withoutGap)
    }
  )
})
