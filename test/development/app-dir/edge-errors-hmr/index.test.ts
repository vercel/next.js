import { nextTestSetup } from 'e2e-utils'
import { waitForRedbox, waitForNoRedbox } from 'next-test-utils'

describe('develop - app-dir - edge errros hmr', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should recover from build errors when server component error', async () => {
    const browser = await next.browser('/')
    await next.patchFile(
      'app/comp.server.js',
      (content) => content.replace('{/* < */}', '<'),
      () => waitForRedbox(browser)
    )

    await waitForNoRedbox(browser)
  })

  it('should recover from build errors when client component error', async () => {
    const browser = await next.browser('/')
    await next.patchFile(
      'app/comp.client.js',
      (content) => content.replace('{/* < */}', '<'),
      () => waitForRedbox(browser)
    )

    await waitForNoRedbox(browser)
  })
})
