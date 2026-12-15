import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'
import { findPort, retry } from 'next-test-utils'
import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import {
  build,
  start,
} from '../../../e2e/app-dir/segment-cache/deployment-skew/servers.mjs'

// Each scenario needs two local builds behind a proxy. Keep the single-server
// header assertions in e2e so they also run against a real deployment.
export function setupDeploymentSkew(
  mode: 'BUILD_ID' | 'DEPLOYMENT_ID' | 'MIXED'
) {
  let cleanup: () => Promise<void>
  let port: number
  // Stop both servers before nextTestSetup removes the fixture directory.
  afterAll(async () => {
    await cleanup?.()
  })

  const { next } = nextTestSetup({
    files: join(
      __dirname,
      '../../../e2e/app-dir/segment-cache/deployment-skew'
    ),
    skipStart: true,
    disableAutoSkewProtection: true,
  })

  // To debug locally, run these in the e2e deployment-skew fixture:
  //   node build.mjs
  //
  // Then start:
  //   node start.mjs
  //
  // This will build two versions of the same app on different ports, then
  // start a proxy server that rewrites incoming requests to one or the other
  // based on the request information.

  beforeAll(async () => {
    build(mode, next.testDir)
    port = await findPort()
    const nextPort1 = await findPort()
    const nextPort2 = await findPort()
    cleanup = await start(port, nextPort1, nextPort2, mode, next.testDir)
  })

  return { next, getPort: () => port }
}

export function runTests(mode: 'BUILD_ID' | 'DEPLOYMENT_ID') {
  const { next, getPort } = setupDeploymentSkew(mode)
  it(
    'does not crash when prefetching a dynamic, non-PPR page ' +
      'on a different deployment',
    async () => {
      // Reproduces a bug that occurred when prefetching a dynamic page
      // from a different deployment, when PPR is disabled. Once PPR is the
      // default, it's OK to rewrite this to use the latest APIs.
      let act
      const browser = await next.browser('/', {
        baseUrl: getPort(),
        beforePageLoad(p: Playwright.Page) {
          act = createRouterAct(p)
        },
      })

      // Initiate a prefetch of link to a different deployment
      await act(async () => {
        const checkbox = await browser.elementByCss(
          '[data-link-accordion="/dynamic-page?deployment=2"]'
        )
        await checkbox.click()
      })

      // Navigate to the target page
      const link = await browser.elementByCss(
        'a[href="/dynamic-page?deployment=2"]'
      )
      await link.click()

      // Should have performed a full-page navigation to the new deployment.
      const buildId = await browser.elementById('build-id')
      expect(await buildId.text()).toBe('Build ID: 2')
    },
    60 * 1000
  )

  it(
    'does not crash when prefetching a static page on a different deployment',
    async () => {
      // Same as the previous test, but for a static page
      let act
      const browser = await next.browser('/', {
        baseUrl: getPort(),
        beforePageLoad(p: Playwright.Page) {
          act = createRouterAct(p)
        },
      })

      // Initiate a prefetch of link to a different deployment
      await act(async () => {
        const checkbox = await browser.elementByCss(
          '[data-link-accordion="/static-page?deployment=2"]'
        )
        await checkbox.click()
      })

      // Navigate to the target page
      const link = await browser.elementByCss(
        'a[href="/static-page?deployment=2"]'
      )
      await link.click()

      // Should have performed a full-page navigation to the new deployment.
      const buildId = await browser.elementById('build-id')
      expect(await buildId.text()).toBe('Build ID: 2')
    },
    60 * 1000
  )

  it(
    'triggers MPA navigation when a server action redirects to a different deployment',
    async () => {
      // Verify that when a server action calls redirect() and the redirect
      // target is served by a different deployment (different build ID), the
      // client falls back to an MPA navigation instead of attempting to apply
      // the foreign RSC payload.
      const browser = await next.browser('/', { baseUrl: getPort() })
      await browser.eval('window.next.router.push("/action-redirect")')
      await browser.waitForElementByCss('#action-page')
      let sawActionRequest = false
      let sawRedirectActionResponse = false
      let actionResponseDeploymentId: string | undefined
      browser.on('request', (request: Playwright.Request) => {
        const headers = request.headers()
        if (request.method() === 'POST' && headers['next-action']) {
          sawActionRequest = true
        }
      })
      browser.on('response', async (response: Playwright.Response) => {
        const request = response.request()
        if (request.method() !== 'POST') {
          return
        }

        const headers = response.headers()
        if (headers['x-action-redirect']) {
          sawRedirectActionResponse = true
          actionResponseDeploymentId = headers['x-nextjs-deployment-id']
        }
      })

      // Verify we're on the action redirect page
      const heading = await browser.elementById('action-page')
      expect(await heading.text()).toBe('Action Redirect Page')

      // Click the button that triggers the server action redirect.
      // In deployment ID mode, the action response carries the
      // x-nextjs-deployment-id header of the pre-fetched redirect target,
      // which is served by deployment 2. It must not be overwritten by the ID
      // of deployment 1, which handled the action. In build ID mode, the
      // response omits that header so the client falls back to the build ID
      // carried in the action Flight payload.
      const button = await browser.elementById('redirect-action-button')
      await button.click()

      await retry(async () => {
        expect(sawActionRequest).toBe(true)
      })

      await retry(async () => {
        expect(sawRedirectActionResponse).toBe(true)
      })

      if (mode === 'DEPLOYMENT_ID') {
        expect(actionResponseDeploymentId).toBe('2')
      } else {
        expect(actionResponseDeploymentId).toBeUndefined()
      }

      // Wait for the navigation to complete.
      // The client detects the mismatch in either the response header or
      // the fallback build ID field and discards the flight data,
      // triggering an MPA navigation (full page load) to the redirect
      // target. The redirect URL (/dynamic-page?deployment=2) goes through
      // the proxy to deployment 2.
      const buildId = await browser.waitForElementByCss('#build-id')
      expect(await buildId.text()).toBe('Build ID: 2')
    },
    60 * 1000
  )

  it(
    'triggers MPA navigation when a server action is handled by a different deployment',
    async () => {
      // Simulates a stale tab whose deployment is no longer reachable: the
      // page is loaded from deployment 1, then every following request
      // (including the server action) is answered by deployment 2. The client
      // must detect the mismatch and reload the page instead of applying the
      // foreign RSC payload, which can reference client modules that don't
      // exist in the stale tab's bundle.
      const browser = await next.browser('/action-refresh', {
        baseUrl: getPort(),
      })
      expect(
        await browser.elementByCss('#action-refresh-build-id').text()
      ).toBe('Build ID: 1')

      // Detects whether the page was reloaded.
      await browser.eval('window.__STALE_TAB_MARKER = true')

      let actionRequestCount = 0
      let actionResponse:
        | { status: number; deploymentId: string | undefined }
        | undefined
      browser.on('request', (request: Playwright.Request) => {
        if (request.method() === 'POST' && request.headers()['next-action']) {
          actionRequestCount++
        }
      })
      browser.on('response', (response: Playwright.Response) => {
        const request = response.request()
        if (request.method() === 'POST' && request.headers()['next-action']) {
          actionResponse = {
            status: response.status(),
            deploymentId: response.headers()['x-nextjs-deployment-id'],
          }
        }
      })

      // The browser context is shared between tests, so make sure the cookie
      // doesn't leak into them.
      try {
        await browser.eval(`document.cookie = 'deployment=2; path=/'`)
        await browser.elementById('refresh-action-button').click()

        await retry(async () => {
          expect(actionResponse).toBeDefined()
        })
        expect(actionResponse.status).toBe(200)
        if (mode === 'DEPLOYMENT_ID') {
          // With a deployment ID, the build ID is omitted from the Flight
          // payload, so the header is the only way to detect the mismatch.
          expect(actionResponse.deploymentId).toBe('2')
        }

        await retry(async () => {
          expect(
            await browser.elementByCss('#action-refresh-build-id').text()
          ).toBe('Build ID: 2')
          expect(
            await browser.eval('window.__STALE_TAB_MARKER')
          ).toBeUndefined()
        })
        expect(actionRequestCount).toBe(1)
      } finally {
        await browser.deleteCookies()
      }
    },
    60 * 1000
  )
}
