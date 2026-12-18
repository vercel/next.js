import { retry } from 'next-test-utils'
import { createRequestTracker } from 'e2e-utils/request-tracker'
import { setupActionSizeLimitTests } from '../action-size-limit-test-utils'

describe('app-dir action size limit invalid config', () => {
  const { next, isNextDeploy, logs, isNextDev } =
    setupActionSizeLimitTests(__dirname)

  describe('should respect the size set in serverActions.bodySizeLimit for multipart fetch actions', () => {
    beforeEach(async () => {
      await next.start()
    })

    it('should error for requests that exceed the size limit', async () => {
      const browser = await next.browser('/form')
      const requestTracker = createRequestTracker(browser)

      const [, actionResponse] = await requestTracker.captureResponse(
        () => browser.elementByCss('#size-3mb').click(),
        { request: { method: 'POST', pathname: '/form' } }
      )
      expect(actionResponse.status()).toBe(413)
      expect(
        await actionResponse.request().headerValue('content-type')
      ).toStartWith('multipart/form-data')

      // The error should have been returned to the client and thrown, triggering the nearest error boundary.
      expect(await browser.elementByCss('#error').text()).toBe(
        'Something went wrong!'
      )

      if (!isNextDeploy) {
        await retry(() => {
          expect(logs).toContainEqual(
            expect.stringMatching(
              isNextDev
                ? 'Error: Body exceeded 2mb limit'
                : // Minified ApiError class name
                  /\w+ \[Error\]: Body exceeded 2mb limit/
            )
          )
          expect(logs).toContainEqual(
            expect.stringContaining(
              'To configure the body size limit for Server Actions, see'
            )
          )
        })
        expect(logs).not.toContainEqual(expect.stringMatching(/^size = /))
      }
    })

    it('should error for requests that exceed the size limit in Edge runtime', async () => {
      const browser = await next.browser('/form-edge')
      const requestTracker = createRequestTracker(browser)

      const [, actionResponse] = await requestTracker.captureResponse(
        () => browser.elementByCss('#size-3mb').click(),
        { request: { method: 'POST', pathname: '/form-edge' } }
      )
      expect(actionResponse.status()).toBe(413)
      expect(
        await actionResponse.request().headerValue('content-type')
      ).toStartWith('multipart/form-data')

      // The error should have been returned to the client and thrown, triggering the nearest error boundary.
      expect(await browser.elementByCss('#error').text()).toBe(
        'Something went wrong!'
      )

      if (!isNextDeploy) {
        await retry(() => {
          expect(logs).toContainEqual(
            expect.stringContaining('Error: Body exceeded 2mb limit')
          )
          expect(logs).toContainEqual(
            expect.stringContaining(
              'To configure the body size limit for Server Actions, see'
            )
          )
        })
        expect(logs).not.toContainEqual(expect.stringMatching(/^size = /))
      }
    })
  })

  describe('should respect the size set in serverActions.bodySizeLimit for multipart MPA actions (no JS)', () => {
    beforeEach(async () => {
      await next.start()
    })

    it.each([
      { runtime: 'Node.js', pathname: '/form' },
      { runtime: 'Edge', pathname: '/form-edge' },
    ])(
      'should respond with a 413 for requests that exceed the size limit in $runtime runtime',
      async ({ pathname }) => {
        const browser = await next.browser(pathname, {
          disableJavaScript: true,
        })
        const requestTracker = createRequestTracker(browser)

        const [, actionResponse] = await requestTracker.captureResponse(
          () => browser.elementByCss('#size-3mb').click(),
          { request: { method: 'POST', pathname } }
        )
        expect(actionResponse.status()).toBe(413)
        expect(actionResponse.headers()['content-type']).toStartWith(
          'text/plain'
        )
        expect(
          await actionResponse.request().headerValue('content-type')
        ).toStartWith('multipart/form-data')

        expect(await browser.elementByCss('body').text()).toContain(
          'Body exceeded 2mb limit.'
        )

        if (!isNextDeploy) {
          await retry(() => {
            expect(logs).toContainEqual(
              expect.stringContaining('Body exceeded 2mb limit')
            )
          })
          expect(logs).not.toContainEqual(expect.stringMatching(/^size = /))
        }
      }
    )
  })
})
