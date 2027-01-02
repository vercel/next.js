/* eslint-disable jest/no-standalone-expect */
import { nextTestSetup, isNextDev } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { registerNestedIndexTests } from '../nested-index-tests'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// Vercel's deploy infrastructure normalizes nested `/index/index/index`
// paths differently from Next.js's local server, so the routing
// assertions here are local-only.
// @force-gate !deploy
describe('nested index.js', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: __dirname,
  })

  it('should ssr page /', async () => {
    const $ = await next.render$('/')
    expect($('#page').text()).toBe('index')
  })

  it('should client render page /', async () => {
    const browser = await next.browser('/')
    const text = await browser.elementByCss('#page').text()
    expect(text).toBe('index')
  })

  it('should follow link to /', async () => {
    const browser = await next.browser('/links')
    await browser.elementByCss('#link1').click()
    await retry(async () => {
      const text = await browser.elementByCss('#page').text()
      expect(text).toBe('index')
    })
  })

  it('should ssr page /index', async () => {
    const $ = await next.render$('/index')
    expect($('#page').text()).toBe('index > index')
  })

  // pages named "index" are never hydrated in Webpack during development
  ;(isNextDev && !isTurbopack ? it.failing : it)(
    'should client render page /index',
    async () => {
      const browser = await next.browser('/index')
      const text = await browser.elementByCss('#page').text()
      expect(text).toBe('index > index')
    }
  )

  it('should follow link to /index', async () => {
    const browser = await next.browser('/links')
    await browser.elementByCss('#link2').click()
    await retry(async () => {
      const text = await browser.elementByCss('#page').text()
      expect(text).toBe('index > index')
    })
  })

  it('should ssr page /index/user', async () => {
    const $ = await next.render$('/index/user')
    expect($('#page').text()).toBe('index > user')
  })

  // pages named "index" are never hydrated in Webpack during development
  ;(isNextDev && !isTurbopack ? it.failing : it)(
    'should client render page /index/user',
    async () => {
      const browser = await next.browser('/index/user')
      const text = await browser.elementByCss('#page').text()
      expect(text).toBe('index > user')
    }
  )

  it('should follow link to /index/user', async () => {
    const browser = await next.browser('/links')
    await browser.elementByCss('#link5').click()
    await retry(async () => {
      const text = await browser.elementByCss('#page').text()
      expect(text).toBe('index > user')
    })
  })

  // Split the four expected hydration timeouts evenly in non-Turbopack dev.
  if (!isNextDev || isTurbopack) {
    registerNestedIndexTests(next, isTurbopack)
  }
})
