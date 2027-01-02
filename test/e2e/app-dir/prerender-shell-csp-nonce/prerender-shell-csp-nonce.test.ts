import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { load } from 'cheerio'

// Shells are only regenerated and shared between requests in production.
// @force-gate !dev && cacheComponents
describe('prerender-shell-csp-nonce', () => {
  const { next } = nextTestSetup({ files: __dirname })

  async function visit(header: string, nonce: string) {
    const response = await next.fetch('/prerender-shell-csp-nonce/page', {
      headers: { [header]: `script-src 'self' 'nonce-${nonce}'` },
    })
    expect(response.status).toBe(200)
    const html = await response.text()
    return { html, shellId: load(html)('#shell').text() }
  }

  for (const header of [
    'content-security-policy',
    'content-security-policy-report-only',
  ]) {
    it(`does not store the nonce from ${header} in a regenerated shell`, async () => {
      const initial = await visit(header, 'visitor-initial')

      const revalidation = await next.fetch(
        '/prerender-shell-csp-nonce/revalidate',
        { method: 'POST' }
      )
      expect(revalidation.status).toBe(204)

      // This visitor triggers the regeneration.
      await visit(header, 'visitor-a')

      await retry(async () => {
        const { html, shellId } = await visit(header, 'visitor-b')
        // Otherwise the old entry is still served and the check proves nothing.
        expect(shellId).not.toBe(initial.shellId)
        expect(html).not.toContain('visitor-a')
      })
    })
  }
})
