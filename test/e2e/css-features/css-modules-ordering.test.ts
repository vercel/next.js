/* oxlint-disable jest-js/no-identical-title */
import { nextTestSetup, type Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'

// https://github.com/vercel/next.js/issues/12343
describe('Basic CSS Modules Ordering', () => {
  ;(process.env.IS_TURBOPACK_TEST ? describe.skip : describe)(
    'useLightningcss(true)',
    () => {
      const { next } = nextTestSetup({
        files: path.join(__dirname, 'fixtures', 'next-issue-12343'),
        nextConfig: {
          experimental: {
            useLightningcss: true,
          },
        },
      })

      async function checkGreenButton(browser: Playwright) {
        await browser.elementByCss('#link-other')
        const titleColor = await browser.eval(() => {
          const el = document.querySelector('#link-other')
          return el ? window.getComputedStyle(el).backgroundColor : ''
        })
        expect(titleColor).toBe('rgb(0, 255, 0)')
      }

      async function checkPinkButton(browser: Playwright) {
        await browser.elementByCss('#link-index')
        const titleColor = await browser.eval(() => {
          const el = document.querySelector('#link-index')
          return el ? window.getComputedStyle(el).backgroundColor : ''
        })
        expect(titleColor).toBe('rgb(255, 105, 180)')
      }

      it('should have correct color on index page (on load)', async () => {
        const browser = await next.browser('/')
        try {
          await checkGreenButton(browser)
        } finally {
          await browser.close()
        }
      })

      it('should have correct color on index page (on hover)', async () => {
        const browser = await next.browser('/')
        try {
          await checkGreenButton(browser)
          await browser.elementByCss('#link-other').moveTo()
          await retry(async () => {
            await checkGreenButton(browser)
          })
        } finally {
          await browser.close()
        }
      })

      it('should have correct color on index page (on nav)', async () => {
        const browser = await next.browser('/')
        try {
          await checkGreenButton(browser)
          await browser.elementByCss('#link-other').click()

          await browser.elementByCss('#link-index')
          await checkPinkButton(browser)

          await browser.elementByCss('#link-index').click()
          await checkGreenButton(browser)
        } finally {
          await browser.close()
        }
      })
    }
  )
  ;(process.env.IS_TURBOPACK_TEST ? describe.skip : describe)(
    'useLightningcss(false)',
    () => {
      const { next } = nextTestSetup({
        files: path.join(__dirname, 'fixtures', 'next-issue-12343'),
        nextConfig: {
          experimental: {
            useLightningcss: false,
          },
        },
      })

      async function checkGreenButton(browser: Playwright) {
        await browser.elementByCss('#link-other')
        const titleColor = await browser.eval(() => {
          const el = document.querySelector('#link-other')
          return el ? window.getComputedStyle(el).backgroundColor : ''
        })
        expect(titleColor).toBe('rgb(0, 255, 0)')
      }

      async function checkPinkButton(browser: Playwright) {
        await browser.elementByCss('#link-index')
        const titleColor = await browser.eval(() => {
          const el = document.querySelector('#link-index')
          return el ? window.getComputedStyle(el).backgroundColor : ''
        })
        expect(titleColor).toBe('rgb(255, 105, 180)')
      }

      it('should have correct color on index page (on load)', async () => {
        const browser = await next.browser('/')
        try {
          await checkGreenButton(browser)
        } finally {
          await browser.close()
        }
      })

      it('should have correct color on index page (on hover)', async () => {
        const browser = await next.browser('/')
        try {
          await checkGreenButton(browser)
          await browser.elementByCss('#link-other').moveTo()
          await retry(async () => {
            await checkGreenButton(browser)
          })
        } finally {
          await browser.close()
        }
      })

      it('should have correct color on index page (on nav)', async () => {
        const browser = await next.browser('/')
        try {
          await checkGreenButton(browser)
          await browser.elementByCss('#link-other').click()

          await browser.elementByCss('#link-index')
          await checkPinkButton(browser)

          await browser.elementByCss('#link-index').click()
          await checkGreenButton(browser)
        } finally {
          await browser.close()
        }
      })
    }
  )
})
