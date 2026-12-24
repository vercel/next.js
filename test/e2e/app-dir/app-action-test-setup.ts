import { FileRef, nextTestSetup, type NextInstance } from 'e2e-utils'
import { join } from 'node:path'

export function setupAppActionTest() {
  const files = join(__dirname, 'actions')
  return nextTestSetup({
    files,
    overrideFiles: process.env.TEST_NODE_MIDDLEWARE
      ? {
          'middleware.js': new FileRef(join(files, 'middleware-node.js')),
        }
      : {},
    dependencies: {
      nanoid: '4.0.1',
      'server-only': 'latest',
    },
  })
}

export function registerExternalRedirectTest(next: NextInstance) {
  it('should handle calls to redirect() with external URLs', async () => {
    const destination =
      'https://next-data-api-endpoint.vercel.app/api/random?page'
    const browser = await next.browser('/client/redirects', {
      async beforePageLoad(page) {
        // Stub only the external document, not the Server Action or the
        // browser's cross-origin navigation.
        await page.route(destination, (route) =>
          route.fulfill({
            contentType: 'text/html',
            body: '<p id="external">External page</p>',
          })
        )
      },
    })

    await browser.elementByCss('#redirect-external').click()

    // The URL changes at commit. Wait for the new document to load before
    // the next test closes this page on the shared browser context.
    expect(await browser.elementById('external').text()).toBe('External page')
    expect(await browser.url()).toBe(destination)
  })
}
