import { join } from 'path'
import { FileRef, nextTestSetup, isNextDeploy } from 'e2e-utils'

describe('navigation between pages and app dir', () => {
  const { next } = nextTestSetup({
    files: new FileRef(__dirname),
    dependencies: {
      '@types/react': 'latest',
    },
  })

  it('It should be able to navigate app -> pages', async () => {
    const browser = await next.browser('/app')
    expect(await browser.elementById('app-page').text()).toBe('App Page')
    // Increased timeout: in dev mode, cross-router navigation triggers on-demand
    // compilation which can take longer than the default timeout.
    await browser
      .elementById('link-to-pages')
      .click()
      .waitForElementByCss('#pages-page', { timeout: 30000 })
    expect(await browser.hasElementByCssSelector('#app-page')).toBeFalse()
    expect(await browser.elementById('pages-page').text()).toBe('Pages Page')
  })

  it('It should be able to navigate pages -> app', async () => {
    const browser = await next.browser('/pages')
    expect(await browser.elementById('pages-page').text()).toBe('Pages Page')
    // Increased timeout: in dev mode, cross-router navigation triggers on-demand
    // compilation which can take longer than the default timeout.
    await browser
      .elementById('link-to-app')
      .click()
      .waitForElementByCss('#app-page', { timeout: 30000 })
    expect(await browser.hasElementByCssSelector('#pages-page')).toBeFalse()
    expect(await browser.elementById('app-page').text()).toBe('App Page')
  })

  // These routes used to target the same RSC pathname in adapter output, even
  // though only the App Router root should receive Flight data.
  it('soft-navigates to the App Router root when /index belongs to Pages', async () => {
    const browser = await next.browser('/app')
    await browser.eval('window.beforeNav = 1')

    await browser
      .elementById('link-to-root')
      .click()
      .waitForElementByCss('#app-root', { timeout: 30000 })

    expect(await browser.elementById('app-root').text()).toBe('App Router Root')
    expect(await browser.eval('location.pathname')).toBe('/')
    expect(await browser.eval('window.beforeNav')).toBe(1)
  })

  it('hard-navigates to the Pages Router index when / belongs to App', async () => {
    const browser = await next.browser('/app')
    await browser.eval('window.beforeNav = 1')

    await browser
      .elementById('link-to-pages-index')
      .click()
      .waitForElementByCss('#pages-index', { timeout: 30000 })

    expect(await browser.elementById('pages-index').text()).toBe(
      'Pages Router Index'
    )
    expect(await browser.eval('location.pathname')).toBe('/index')
    expect(await browser.eval('window.beforeNav')).toBeUndefined()
  })

  // TODO: re-enable after 404 transition bug is addressed
  if (!isNextDeploy) {
    it('It should be able to navigate pages -> app and go back an forward', async () => {
      const browser = await next.browser('/pages')
      // Increased timeout: in dev mode, cross-router navigation triggers on-demand
      // compilation which can take longer than the default timeout.
      await browser
        .elementById('link-to-app')
        .click()
        .waitForElementByCss('#app-page', { timeout: 30000 })
      await browser
        .back()
        .waitForElementByCss('#pages-page', { timeout: 30000 })
      expect(await browser.hasElementByCssSelector('#app-page')).toBeFalse()
      expect(await browser.elementById('pages-page').text()).toBe('Pages Page')
      await browser
        .forward()
        .waitForElementByCss('#app-page', { timeout: 30000 })
      expect(await browser.hasElementByCssSelector('#pages-page')).toBeFalse()
      expect(await browser.elementById('app-page').text()).toBe('App Page')
    })

    it('It should be able to navigate app -> pages and go back and forward', async () => {
      const browser = await next.browser('/app')
      // Increased timeout: in dev mode, cross-router navigation triggers on-demand
      // compilation which can take longer than the default timeout.
      await browser
        .elementById('link-to-pages')
        .click()
        .waitForElementByCss('#pages-page', { timeout: 30000 })
      await browser.back().waitForElementByCss('#app-page', { timeout: 30000 })
      expect(await browser.hasElementByCssSelector('#pages-page')).toBeFalse()
      expect(await browser.elementById('app-page').text()).toBe('App Page')
      await browser
        .forward()
        .waitForElementByCss('#pages-page', { timeout: 30000 })
      expect(await browser.hasElementByCssSelector('#app-page')).toBeFalse()
      expect(await browser.elementById('pages-page').text()).toBe('Pages Page')
    })
  }
})

describe('navigation to auto-static / and prerendered /index', () => {
  const { next } = nextTestSetup({
    files: {
      'app/layout.tsx': new FileRef(join(__dirname, 'app/layout.tsx')),
      'app/app/page.tsx': new FileRef(join(__dirname, 'app/app/page.tsx')),
      'pages/pages.tsx': new FileRef(join(__dirname, 'pages/pages.tsx')),
      'pages/index.tsx': new FileRef(
        join(__dirname, 'fixtures/static-pages-index/pages/index.tsx')
      ),
      'pages/index/index.tsx': new FileRef(
        join(__dirname, 'fixtures/static-pages-index/pages/index/index.tsx')
      ),
    },
  })

  it.each([
    {
      pathname: '/',
      link: 'link-to-root',
      selector: '#pages-root',
      text: 'Auto-static Pages Root',
    },
    {
      pathname: '/index',
      link: 'link-to-pages-index',
      selector: '#pages-index',
      text: 'Prerendered Pages Index',
    },
  ])('hard-navigates from App to Pages $pathname', async (testCase) => {
    const browser = await next.browser('/app')
    await browser.eval('window.beforeNav = 1')

    await browser.elementById(testCase.link).click()

    // Check the document's HTML independently of client styling or hydration.
    expect(
      await browser
        .elementByCss(testCase.selector, { state: 'attached', timeout: 30000 })
        .text()
    ).toBe(testCase.text)
    expect(await browser.eval('location.pathname')).toBe(testCase.pathname)
    expect(await browser.eval('window.beforeNav')).toBeUndefined()
  })
})
