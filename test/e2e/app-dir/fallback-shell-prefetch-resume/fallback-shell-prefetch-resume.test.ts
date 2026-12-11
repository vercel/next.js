import { isNextDeploy, isNextStart, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { NextDeployInstance } from '../../../lib/next-modes/next-deploy'

// Pin the deployed fixture to the affected release while reproducing the
// empty-shell resume failure, rather than the canary build used by default.
if (isNextDeploy) {
  process.env.NEXT_TEST_VERSION = '16.5.1'
}

describe('fallback shell prefetch resume', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: isNextStart
      ? {
          NEXT_PRIVATE_TEST_HEADERS: '1',
          NEXT_PRIVATE_MINIMAL_MODE: '1',
        }
      : {},
  })

  it('renders an ungenerated catch-all route after a client navigation', async () => {
    // Exercises the same blocking prefetch through public Link/browser
    // behavior, without synthesizing adapter headers.
    const outputIndex = next.cliOutput.length
    const since = new Date()
    const browser = await next.browser('/')

    // Let the blocking route prefetch complete before navigating.
    await browser.waitForIdleNetwork()
    await browser.elementByCss('#listing-link').click()
    await retry(async () => {
      expect(await browser.elementByCss('h1').text()).toBe('listing')
    })

    if (!isNextDeploy) {
      expect(next.cliOutput.slice(outputIndex)).not.toContain(
        'postponed state should not be provided when fallback params are provided'
      )
    } else if (
      !process.env.NEXT_TEST_DEPLOY_SCRIPT_PATH &&
      !process.env.NEXT_TEST_DEPLOY_LOGS_SCRIPT_PATH
    ) {
      // A CDN 200 can hide a failed prerender-function resume, so also check
      // the deployment's runtime logs for the invariant.
      const deadline = Date.now() + 60_000
      await retry(async () => {
        const output = await (next as NextDeployInstance).getRuntimeLogs({
          since,
          deadline,
        })
        expect(output).toContain('catch-all render: listing')
        expect(output).not.toContain(
          'postponed state should not be provided when fallback params are provided'
        )
      }, 60_000)
    }
  })

  // The adapter invocation is synthesized only for local production servers.
  // Dev and deploy modes cover the same navigation through the browser test.
  if (isNextStart) {
    it('resumes a blocking prefetch against a fallback PPR shell', async () => {
      // The build produces a generic fallback shell for the catch-all route.
      // A blocking prefetch of an ungenerated URL resumes from that shell.
      const metadata = await next.readJSON('.next/server/app/[slug].meta')
      const postponed = metadata.postponed as string
      expect(postponed).toEqual(expect.any(String))

      const outputIndex = next.cliOutput.length
      const response = await next.fetch('/[slug]', {
        method: 'POST',
        headers: {
          rsc: '1',
          'next-router-prefetch': '1',
          'next-resume': '1',
          'content-type': 'text/plain',
          'x-matched-path': '/[slug]',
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
  }
})
