import { nextTestSetup } from 'e2e-utils'
import cheerio from 'cheerio'

describe('pages-suspense-csp-nonce', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should add the nonce to the inline scripts React writes for Suspense boundaries', async () => {
    const response = await next.fetch('/')
    expect(response.headers.get('content-security-policy')).toContain(
      'nonce-test-nonce'
    )
    const $ = cheerio.load(await response.text())

    const inlineScripts = $('script:not([src])')
      .toArray()
      .map((element) => ({
        text: $(element).text().slice(0, 40),
        nonce: $(element).attr('nonce'),
      }))

    // React's boundary reveal script.
    expect(inlineScripts.some((script) => script.text.includes('$RC'))).toBe(
      true
    )
    expect(
      inlineScripts.filter((script) => script.nonce !== 'test-nonce')
    ).toEqual([])
  })
})
