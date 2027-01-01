import type * as Playwright from 'playwright'
import { retry } from 'next-test-utils'
import { isNextDeploy, isNextDev, nextTestSetup } from 'e2e-utils'

describe('segment cache (deployment skew)', () => {
  if (isNextDev) {
    test('should not run during dev', () => {})
    return
  }

  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: {
      // rely on skew protection when deployed
      NEXT_DEPLOYMENT_ID: isNextDeploy ? undefined : 'test-deployment-id',
    },
    disableAutoSkewProtection: true,
  })

  describe('header with deployment id', () => {
    beforeAll(async () => {
      await next.start()
    })

    // Deployment skew is hard to properly e2e deploy test, so this just checks for the header.
    it('header is set on RSC responses', async () => {
      for (const route of ['/dynamic-page', '/static-page']) {
        await next.fetch(route)
        let res = await next.fetch(`${route}?_rsc=`, {
          headers: { rsc: '1' },
        })

        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toBe('text/x-component')
        expect(res.headers.get('x-nextjs-deployment-id')).toBeTruthy()
      }
    })

    it('header is set on Server Action responses', async () => {
      const browser = await next.browser('/action-refresh')
      const actionResponses: Array<{
        status: number
        deploymentId: string | undefined
      }> = []
      browser.on('response', (response: Playwright.Response) => {
        const request = response.request()
        if (request.method() === 'POST' && request.headers()['next-action']) {
          actionResponses.push({
            status: response.status(),
            deploymentId: response.headers()['x-nextjs-deployment-id'],
          })
        }
      })

      await browser.elementById('refresh-action-button').click()

      await retry(async () => {
        expect(actionResponses).toHaveLength(1)
      })
      expect(actionResponses[0].status).toBe(200)
      expect(actionResponses[0].deploymentId).toBeTruthy()
    })
  })
})
