import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('rewrites manual href/as', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should allow manual href/as on index page', async () => {
    const browser = await next.browser('/')

    expect(await browser.elementByCss('#index').text()).toBe('index page')
    expect(await browser.hasElementByCssSelector('#modal')).toBeFalsy()
    await browser.eval('window.beforeNav = 1')

    await browser.elementByCss('#to-modal').click()

    await retry(async () => {
      expect(await browser.elementByCss('#index').text()).toBe('index page')
      expect(await browser.hasElementByCssSelector('#modal')).toBeTruthy()
      expect(JSON.parse(await browser.elementByCss('#query').text())).toEqual({
        imageId: '123',
      })
    })
    expect(await browser.eval('window.beforeNav')).toBe(1)

    await browser
      .elementByCss('#to-preview')
      .click()
      .waitForElementByCss('#preview')

    await retry(async () => {
      expect(await browser.elementByCss('#preview').text()).toBe('preview page')
      expect(JSON.parse(await browser.elementByCss('#query').text())).toEqual({
        slug: '123',
      })
    })
    expect(await browser.eval('window.beforeNav')).toBe(1)

    await browser.back().waitForElementByCss('#index')

    await browser
      .elementByCss('#to-another')
      .click()
      .waitForElementByCss('#another')

    await retry(async () => {
      expect(await browser.elementByCss('#another').text()).toBe('another page')
      expect(JSON.parse(await browser.elementByCss('#query').text())).toEqual(
        {}
      )
    })
    expect(await browser.eval('window.beforeNav')).toBe(1)

    await browser.back().waitForElementByCss('#index')

    await browser
      .elementByCss('#to-rewrite-me')
      .click()
      .waitForElementByCss('#another')

    await retry(async () => {
      expect(await browser.elementByCss('#another').text()).toBe('another page')
      expect(JSON.parse(await browser.elementByCss('#query').text())).toEqual(
        {}
      )
    })
    expect(await browser.eval('window.beforeNav')).toBe(1)

    await browser.back().waitForElementByCss('#index')

    await browser.elementByCss('#to-index-as-rewrite').click()

    await retry(async () => {
      expect(await browser.eval('window.location.pathname')).toBe('/rewrite-me')
      expect(await browser.elementByCss('#index').text()).toBe('index page')
      expect(JSON.parse(await browser.elementByCss('#query').text())).toEqual(
        {}
      )
    })
    expect(await browser.eval('window.beforeNav')).toBe(1)
  })

  it('should allow manual href/as on dynamic page', async () => {
    const browser = await next.browser('/preview/123')

    expect(await browser.elementByCss('#preview').text()).toBe('preview page')
    await browser.eval('window.beforeNav = 1')

    await browser
      .elementByCss('#to-modal')
      .click()
      .waitForElementByCss('#index')

    await retry(async () => {
      expect(await browser.elementByCss('#index').text()).toBe('index page')
      expect(await browser.hasElementByCssSelector('#modal')).toBeTruthy()
      expect(JSON.parse(await browser.elementByCss('#query').text())).toEqual({
        imageId: '123',
      })
    })
    expect(await browser.eval('window.beforeNav')).toBe(1)

    await browser
      .elementByCss('#to-preview')
      .click()
      .waitForElementByCss('#preview')

    await retry(async () => {
      expect(await browser.elementByCss('#preview').text()).toBe('preview page')
      expect(JSON.parse(await browser.elementByCss('#query').text())).toEqual({
        slug: '123',
      })
    })
    expect(await browser.eval('window.beforeNav')).toBe(1)

    await browser.elementByCss('#to-preview').click()

    expect(await browser.elementByCss('#preview').text()).toBe('preview page')
    expect(await browser.eval('window.beforeNav')).toBe(1)
    await retry(async () => {
      const query = JSON.parse(
        await browser.eval('document.querySelector("#query").innerHTML')
      )
      expect(query.slug).toBe('321')
    })

    await browser
      .elementByCss('#to-another')
      .click()
      .waitForElementByCss('#another')

    await retry(async () => {
      expect(await browser.elementByCss('#another').text()).toBe('another page')
      expect(JSON.parse(await browser.elementByCss('#query').text())).toEqual(
        {}
      )
    })
    expect(await browser.eval('window.beforeNav')).toBe(1)

    await browser.back().waitForElementByCss('#preview')
    await browser
      .elementByCss('#to-rewrite-me')
      .click()
      .waitForElementByCss('#another')

    await retry(async () => {
      expect(await browser.elementByCss('#another').text()).toBe('another page')
      expect(JSON.parse(await browser.elementByCss('#query').text())).toEqual(
        {}
      )
    })
    expect(await browser.eval('window.beforeNav')).toBe(1)

    await browser.back().waitForElementByCss('#preview')

    await browser.elementByCss('#to-preview-as-rewrite').click()

    await retry(async () => {
      expect(await browser.eval('window.location.pathname')).toBe('/rewrite-me')
      expect(await browser.elementByCss('#preview').text()).toBe('preview page')
      expect(JSON.parse(await browser.elementByCss('#query').text())).toEqual({
        slug: '321',
      })
    })
    expect(await browser.eval('window.beforeNav')).toBe(1)

    await browser.back().waitForElementByCss('#preview')

    await browser
      .elementByCss('#to-news-as-blog')
      .click()
      .waitForElementByCss('#news')

    await retry(async () => {
      expect(await browser.elementByCss('#news').text()).toBe('news page')
      expect(await browser.elementByCss('#asPath').text()).toBe('/blog')
      expect(JSON.parse(await browser.elementByCss('#query').text())).toEqual(
        {}
      )
    })
    expect(await browser.eval('window.beforeNav')).toBe(1)
  })
})
