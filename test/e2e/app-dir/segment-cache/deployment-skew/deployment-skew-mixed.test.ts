import type * as Playwright from 'playwright'
import { findPort, retry } from 'next-test-utils'
import { build, start } from './servers.mjs'
import { setupDeploymentSkew } from '../deployment-skew-helpers'

// Simulates deployment skew across two local production builds behind a local
// HTTP proxy; deploy mode covers single-deployment headers in deployment-skew.test.ts.
// @force-gate start
describe('segment cache (deployment skew)', () => {
  const { next } = setupDeploymentSkew(__dirname)
  let cleanup: () => Promise<void>
  let port: number

  describe('with a redirect target without NEXT_DEPLOYMENT_ID', () => {
    beforeAll(async () => {
      build('MIXED', next.testDir)
      const proxyPort = (port = await findPort())
      const nextPort1 = await findPort()
      const nextPort2 = await findPort()
      cleanup = await start(
        proxyPort,
        nextPort1,
        nextPort2,
        'MIXED',
        next.testDir
      )
    })

    afterAll(async () => {
      await cleanup()
    })

    it(
      'triggers MPA navigation when a server action redirects to it',
      async () => {
        // Deployment 1 uses a deployment ID and handles the action.
        // Deployment 2 serves the redirect target and only has a build ID,
        // like a zone without skew protection, so its RSC response has no
        // x-nextjs-deployment-id header. The action response must not get
        // deployment 1's ID either: the client then falls back to the
        // foreign build ID in the payload and reloads the page.
        const browser = await next.browser('/action-redirect', {
          baseUrl: port,
        })
        await browser.waitForElementByCss('#action-page')
        await browser.eval('window.__beforeActionRedirect = true')

        let sawRedirectActionResponse = false
        let actionResponseDeploymentId: string | undefined
        browser.on('response', (response: Playwright.Response) => {
          const request = response.request()
          if (
            request.method() === 'POST' &&
            response.headers()['x-action-redirect']
          ) {
            sawRedirectActionResponse = true
            actionResponseDeploymentId =
              response.headers()['x-nextjs-deployment-id']
          }
        })

        await browser.elementById('redirect-action-button').click()

        await retry(async () => {
          expect(sawRedirectActionResponse).toBe(true)
        })
        expect(actionResponseDeploymentId).toBeUndefined()

        const buildId = await browser.waitForElementByCss('#build-id')
        expect(await buildId.text()).toBe('Build ID: 2')
        // A full page load clears the marker. Applying the foreign payload
        // client-side would keep it.
        expect(await browser.eval('window.__beforeActionRedirect')).toBe(
          undefined
        )
      },
      60 * 1000
    )
  })
})
