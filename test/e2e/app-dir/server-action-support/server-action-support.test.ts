import { nextTestSetup } from 'e2e-utils'

// The client router's support for calling Server Actions is only loaded by
// routes that have one. See client/components/server-action-support.ts.
describe('server-action-support', () => {
  const { next, isNextStart } = nextTestSetup({
    files: __dirname,
  })

  const routes = ['prop', 'imported', 'lazy', 'reference']

  describe.each([
    [
      'initial load',
      // React doesn't hydrate a loading state that was rendered on the server,
      // so an action in there can only be called after a client navigation.
      routes,
      (name: string) => next.browser(`/${name}`),
    ],
    [
      'client navigation from a route without actions',
      [...routes, 'loading'],
      async (name: string) => {
        const browser = await next.browser('/')
        await browser.elementByCss(`#to-${name}`).click()
        return browser
      },
    ],
  ])('%s', (_, names, open) => {
    it.each(names)('calls an action: %s', async (name) => {
      const browser = await open(name)
      await browser.elementByCss(`#${name}`).click()
      await browser.waitForElementByCss(`#${name}-result:not(:empty)`)
      expect(await browser.elementByCss(`#${name}-result`).text()).toBe(
        `called ${name}`
      )
    })

    it('calls an action that was returned by another action', async () => {
      const browser = await open('returned')
      await browser.elementByCss('#returned').click()
      await browser.elementByCss('#inner').click()
      await browser.waitForElementByCss('#inner-result:not(:empty)')
      expect(await browser.elementByCss('#inner-result').text()).toBe(
        'called inner'
      )
    })
  })

  if (isNextStart) {
    const loadsSupport = async (path: string) => {
      const $ = await next.render$(path)
      const sources = $('script[src]')
        .toArray()
        .map((script) => $(script).attr('src')!)
      expect(sources.length).toBeGreaterThan(0)
      const chunks = await Promise.all(
        sources.map(async (src) => (await next.fetch(src)).text())
      )
      // A message that only the implementation of Server Actions contains.
      return chunks.some((chunk) =>
        chunk.includes('was not found on the server')
      )
    }

    it('does not load the support on routes without actions', async () => {
      expect(await loadsSupport('/')).toBe(false)
      expect(await loadsSupport('/prop/nested')).toBe(false)
    })

    it('loads the support on routes with actions', async () => {
      expect(await loadsSupport('/prop')).toBe(true)
      expect(await loadsSupport('/imported')).toBe(true)
    })
  }
})
