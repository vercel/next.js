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

  function openForm(prefix: string) {
    return next.browser(`${prefix}/form`, {
      async beforePageLoad(page) {
        if (!prefix) {
          // A proxy adds the internal base path to both the form and its POST.
          await page.route('**/form', (route) =>
            route.continue({ url: `${next.url}/base/form` })
          )
        }
      },
    })
  }

  it.each(['/base', ''])(
    'resolves a relative redirect with public prefix "%s"',
    async (prefix) => {
      const browser = await openForm(prefix)
      await browser.eval('window.beforeAction = true')
      await browser.elementByCss('button[value="relative"]').click()
      expect(await browser.waitForElementByCss('#server').text()).toBe(
        'relative'
      )
      expect(await browser.url()).toBe(
        `${next.url}${prefix}/dashboard?tag=relative#keep`
      )
      expect(await browser.elementByCss('#client').text()).toBe(
        '/dashboard:relative'
      )
      expect(await browser.eval('window.beforeAction')).toBe(true)
    }
  )

  it.each(['/base', ''])(
    'keeps the canonical app root with public prefix "%s"',
    async (prefix) => {
      const browser = await openForm(prefix)
      await browser.elementByCss('button[value="home"]').click()
      await browser.waitForElementByCss('button[value="chain"]')
      expect(await browser.url()).toBe(
        `${next.url}${prefix || '/'}?tag=home#anchor`
      )
    }
  )
})
