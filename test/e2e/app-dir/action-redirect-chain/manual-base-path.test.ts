import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'node:path'
import nextConfig from './next.config'

describe('Server Action redirects with manualClientBasePath', () => {
  const { next } = nextTestSetup({
    files: { app: new FileRef(join(__dirname, 'app')) },
    nextConfig: {
      ...nextConfig,
      experimental: { manualClientBasePath: true },
    },
  })

  it('preserves the explicit base path of an absolute redirect', async () => {
    const browser = await next.browser('/base')
    await browser.eval('window.beforeAction = true')
    await browser.elementByCss('button[value="absolute"]').click()
    expect(await browser.waitForElementByCss('#server').text()).toBe('entry')
    expect(await browser.url()).toBe(
      `${next.url}/base/dashboard?tag=entry#keep`
    )
    expect(await browser.elementByCss('#client').text()).toBe(
      '/dashboard:entry'
    )
    expect(await browser.eval('window.beforeAction')).toBe(true)
  })
})
