import { nextTestSetup } from 'e2e-utils'

describe('Server Action redirect chains', () => {
  const { next, isTurbopack } = nextTestSetup({ files: __dirname })

  it('keeps a single automatic base path after a relative redirect', async () => {
    const browser = await next.browser('/base/form')
    await browser.elementByCss('button[value="relative"]').click()
    expect(await browser.waitForElementByCss('#server').text()).toBe('relative')
    expect(await browser.url()).toBe(
      `${next.url}/base/dashboard?tag=relative#keep`
    )
  })

  it('keeps the canonical app root after a relative redirect chain', async () => {
    const browser = await next.browser('/base/form')
    await browser.elementByCss('button[value="home"]').click()
    await browser.waitForElementByCss('button[value="chain"]')
    expect(await browser.url()).toBe(`${next.url}/base?tag=home#anchor`)
  })

  it.each([
    {
      target: 'chain',
      url: '/dashboard?tag=entry#keep',
      server: 'entry',
      client: '/dashboard:entry',
      push: true,
    },
    {
      target: 'handler',
      url: '/dashboard?tag=a%20b&tag=c%2Bd;e#new',
      server: 'a b,c+d;e',
      client: '/dashboard:a b,c+d;e',
      push: false,
    },
    {
      target: 'vanished',
      url: '/vanished',
      server: 'Not found',
      client: '/vanished:',
      push: true,
    },
    {
      target: 'missing',
      url: '/never-existed',
      server: 'Not found',
      client: '/never-existed:',
      push: false,
    },
    ...['rewrite', 'both'].map((target) => ({
      target,
      url: '/alias',
      server: 'rewrite',
      client: '/alias:',
      push: true,
    })),
  ])(
    'uses the public URL after $target',
    async ({ target, url, server, client, push }) => {
      const browser = await next.browser('/base/prior')
      await browser.elementById('form-link').click()
      await browser.waitForElementByCss('form')
      const length = await browser.eval('window.history.length')
      const redirects: string[] = []
      browser.on('response', (response) => {
        if (response.request().method() === 'POST') {
          redirects.push(response.headers()['x-action-redirect'])
        }
      })
      await browser.eval('window.beforeAction = true')
      await browser.elementByCss(`button[value="${target}"]`).click()

      async function checkDestination() {
        expect(await browser.waitForElementByCss('#server').text()).toBe(server)
        expect(await browser.url()).toBe(`${next.url}/base${url}`)
        expect(await browser.elementByCss('#client').text()).toBe(client)
        // Turbopack emits /_not-found, which the router treats as a new root.
        const hardNavigation = isTurbopack && target === 'missing'
        expect(await browser.eval('window.beforeAction')).toBe(
          hardNavigation ? undefined : true
        )
        expect(redirects).toEqual([`${url};${push ? 'push' : 'replace'}`])
      }

      await checkDestination()
      expect(await browser.eval('window.history.length')).toBe(
        length + (push ? 1 : 0)
      )

      await browser.back()
      await browser.waitForElementByCss(push ? 'form' : '#form-link')
      expect(await browser.url()).toBe(
        next.url + (push ? '/base' : '/base/prior')
      )
      await browser.forward()
      await checkDestination()
    }
  )
})
