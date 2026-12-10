import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// This test synthesizes an adapter invocation using private runtime
// switches; it does not exercise the deployed platform proxy.
// @force-gate !deploy
describe('fallback shell prefetch resume', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      NEXT_PRIVATE_TEST_HEADERS: '1',
      NEXT_PRIVATE_MINIMAL_MODE: '1',
    },
  })

  it('renders an ungenerated catch-all route after a client navigation', async () => {
    // Exercises the same blocking prefetch through public Link/browser
    // behavior, without synthesizing adapter headers.
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/')

    await browser.elementByCss('#listing-link').click()
    await retry(async () => {
      expect(await browser.elementByCss('h1').text()).toBe('listing')
    })

    expect(next.cliOutput.slice(outputIndex)).not.toContain(
      'postponed state should not be provided when fallback params are provided'
    )
  })

  it('resumes a blocking prefetch against a fallback PPR shell', async () => {
    // The build produces a generic fallback shell for the catch-all route.
    // A blocking prefetch of an ungenerated URL resumes from that shell.
    const metadata = await next.readJSON('.next/server/app/[...slug].meta')
    const postponed = metadata.postponed as string
    expect(postponed).toEqual(expect.any(String))

    const outputIndex = next.cliOutput.length
    const response = await next.fetch('/[...slug]', {
      method: 'POST',
      headers: {
        rsc: '1',
        'next-router-prefetch': '1',
        'next-resume': '1',
        'content-type': 'text/plain',
        'x-matched-path': '/[...slug]',
        // An empty route-matches header marks a fallback-shell render whose
        // params were filtered out by the platform.
        'x-now-route-matches': '',
      },
      body: postponed,
    })

    // The fallback params are resolved by the resumed render, so supplying the
    // shell's postponed state must not fail with
    // "postponed state should not be provided when fallback params are provided".
    expect(next.cliOutput.slice(outputIndex)).not.toContain(
      'postponed state should not be provided when fallback params are provided'
    )
    expect(response.status).toBe(200)
  })
})
