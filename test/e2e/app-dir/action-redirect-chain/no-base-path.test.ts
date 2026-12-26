import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'node:path'
import nextConfig from './next.config'

describe('Server Action redirects without a base path', () => {
  const { next } = nextTestSetup({
    files: { app: new FileRef(join(__dirname, 'app')) },
    nextConfig: { ...nextConfig, basePath: '' },
  })

  it('keeps the explicit origin when following an absolute redirect', async () => {
    const browser = await next.browser('/form')
    const redirects: string[] = []
    browser.on('response', (response) => {
      if (response.request().method() === 'POST') {
        redirects.push(response.headers()['x-action-redirect'])
      }
    })
    await browser.eval('window.beforeAction = true')
    await browser.elementByCss('button[value="absolute"]').click()
    const destination = `${next.url}/dashboard?tag=entry#keep`
    expect(await browser.waitForElementByCss('#server').text()).toBe('entry')
    expect(await browser.url()).toBe(destination)
    expect(redirects).toEqual([`${destination};push`])
    expect(await browser.eval('window.beforeAction')).toBe(true)
  })
})
