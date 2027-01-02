import cheerio from 'cheerio'
import { nextTestSetup } from 'e2e-utils'
import { createRouterAct } from 'router-act'

const prefix = '/children-collision'

describe('parallel-routes-explicit-children-collision', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it.each(['alpha', 'beta'])(
    'keeps the ordinary dynamic page and independent side slot for %s',
    async (id) => {
      const response = await next.fetch(`${prefix}/dynamic/${id}`)
      expect(response.status).toBe(200)
      const $ = cheerio.load(await response.text())

      expect($('#ordinary').text()).toBe('ordinary dynamic page')
      expect($('#explicit')).toHaveLength(0)
      expect($('#side').text()).toBe('independent side slot')
    }
  )

  it.each([
    ['/required/one/two', 'ordinary required catch-all'],
    ['/optional', 'ordinary optional catch-all'],
    ['/optional/one/two', 'ordinary optional catch-all'],
  ])('keeps the ordinary catch-all page for %s', async (path, content) => {
    const response = await next.fetch(`${prefix}${path}`)
    expect(response.status).toBe(200)
    const $ = cheerio.load(await response.text())

    expect($('#ordinary').text()).toBe(content)
    expect($('#explicit')).toHaveLength(0)
  })

  it('retains the ordinary page behind a modal until a hard reload', async () => {
    const host = `${prefix}/modal`
    const detail = `${host}/detail`
    let act: ReturnType<typeof createRouterAct>
    const browser = await next.browser(host, {
      beforePageLoad(page) {
        act = createRouterAct(page)
      },
    })

    expect(await browser.elementById('ordinary').text()).toBe(
      'ordinary modal host'
    )
    expect(await browser.hasElementByCss('#explicit')).toBe(false)
    expect(await browser.hasElementByCss('#intercepted')).toBe(false)

    await act!(
      async () => {
        await browser.elementById('show-link').click()
        await browser.elementByCss(`a[href="${detail}"]`).click()
      },
      { includes: 'intercepted detail' }
    )

    expect(new URL(await browser.url()).pathname).toBe(detail)
    expect(await browser.waitForElementByCss('#intercepted').text()).toBe(
      'intercepted detail'
    )
    expect(await browser.elementById('ordinary').text()).toBe(
      'ordinary modal host'
    )
    expect(await browser.hasElementByCss('#canonical')).toBe(false)
    expect(await browser.hasElementByCss('#explicit')).toBe(false)

    await browser.refresh()
    expect(await browser.waitForElementByCss('#canonical').text()).toBe(
      'canonical detail'
    )
    expect(await browser.hasElementByCss('#ordinary')).toBe(false)
    expect(await browser.hasElementByCss('#explicit')).toBe(false)
    expect(await browser.hasElementByCss('#intercepted')).toBe(false)
  })
})
