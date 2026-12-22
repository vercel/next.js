/* eslint-disable jest/no-standalone-expect */
/* oxlint-disable jest-js/no-identical-title */
import { isNextStart, nextTestSetup, type Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'

// https://github.com/vercel/next.js/issues/12445
// This feature is not supported in Turbopack
describe('CSS Modules Composes Ordering', () => {
  ;(process.env.IS_TURBOPACK_TEST ? describe.skip : describe)(
    'useLightningcss(true)',
    () => {
      const { next } = nextTestSetup({
        files: path.join(__dirname, 'fixtures', 'composes-ordering'),
        nextConfig: {
          experimental: {
            useLightningcss: true,
          },
        },
      })

      async function checkBlackTitle(browser: Playwright) {
        await browser.elementByCss('#black-title')
        const titleColor = await browser.eval(() => {
          const el = document.querySelector('#black-title')
          return el ? window.getComputedStyle(el).color : ''
        })
        expect(titleColor).toBe('rgb(17, 17, 17)')
      }

      async function checkRedTitle(browser: Playwright) {
        await browser.elementByCss('#red-title')
        const titleColor = await browser.eval(() => {
          const el = document.querySelector('#red-title')
          return el ? window.getComputedStyle(el).color : ''
        })
        expect(titleColor).toBe('rgb(255, 0, 0)')
      }

      it('should have correct color on index page (on load)', async () => {
        const browser = await next.browser('/')
        try {
          await checkBlackTitle(browser)
        } finally {
          await browser.close()
        }
      })

      it('should have correct color on index page (on hover)', async () => {
        const browser = await next.browser('/')
        try {
          await checkBlackTitle(browser)
          await browser.elementByCss('#link-other').moveTo()
          await retry(async () => {
            await checkBlackTitle(browser)
          })
        } finally {
          await browser.close()
        }
      })
      ;(isNextStart ? it : it.skip)(
        'should not change color on hover',
        async () => {
          const browser = await next.browser('/')
          try {
            await checkBlackTitle(browser)
            await browser.elementByCss('#link-other').moveTo()
            await retry(async () => {
              await checkBlackTitle(browser)
            })
          } finally {
            await browser.close()
          }
        }
      )
      ;(isNextStart ? it : it.skip)(
        'should have correct CSS injection order',
        async () => {
          const browser = await next.browser('/')
          try {
            await checkBlackTitle(browser)

            const prevSiblingHref = await browser.eval(() => {
              const el = document.querySelector(
                'link[rel=stylesheet][data-n-p]'
              )?.previousSibling as Element | null
              return el?.getAttribute('href') ?? null
            })
            const currentPageHref = await browser.eval(() => {
              return document
                .querySelector('link[rel=stylesheet][data-n-p]')
                ?.getAttribute('href')
            })
            expect(prevSiblingHref).toBeDefined()
            expect(prevSiblingHref).toBe(currentPageHref)

            await browser.elementByCss('#link-other').click()
            await checkRedTitle(browser)

            const newPrevSibling = await browser.eval(() => {
              const el = document.querySelector('style[data-n-href]')
                ?.previousSibling as Element | null
              return el?.getAttribute('data-n-css') ?? null
            })
            const newPageHref = await browser.eval(() => {
              return document
                .querySelector('style[data-n-href]')
                ?.getAttribute('data-n-href')
            })
            expect(newPrevSibling).toBe('')
            expect(newPageHref).toBeDefined()
            expect(newPageHref).not.toBe(currentPageHref)

            await browser.elementByCss('#link-index').click()
            await checkBlackTitle(browser)

            const newPrevSibling2 = await browser.eval(() => {
              const el = document.querySelector('style[data-n-href]')
                ?.previousSibling as Element | null
              return el?.getAttribute('data-n-css') ?? null
            })
            const newPageHref2 = await browser.eval(() => {
              return document
                .querySelector('style[data-n-href]')
                ?.getAttribute('data-n-href')
            })
            expect(newPrevSibling2).toBe('')
            expect(newPageHref2).toBeDefined()
            expect(newPageHref2).toBe(currentPageHref)
          } finally {
            await browser.close()
          }
        }
      )

      it('should have correct color on index page (on nav from index)', async () => {
        const browser = await next.browser('/')
        try {
          await checkBlackTitle(browser)
          await browser.elementByCss('#link-other').click()

          await browser.elementByCss('#link-index')
          await checkRedTitle(browser)

          await browser.elementByCss('#link-index').click()
          await checkBlackTitle(browser)
        } finally {
          await browser.close()
        }
      })

      it('should have correct color on index page (on nav from other)', async () => {
        const browser = await next.browser('/other')
        try {
          await checkRedTitle(browser)
          await browser.elementByCss('#link-index').click()

          await browser.elementByCss('#link-other')
          await checkBlackTitle(browser)

          await browser.elementByCss('#link-other').click()
          await checkRedTitle(browser)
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
        files: path.join(__dirname, 'fixtures', 'composes-ordering'),
        nextConfig: {
          experimental: {
            useLightningcss: false,
          },
        },
      })

      async function checkBlackTitle(browser: Playwright) {
        await browser.elementByCss('#black-title')
        const titleColor = await browser.eval(() => {
          const el = document.querySelector('#black-title')
          return el ? window.getComputedStyle(el).color : ''
        })
        expect(titleColor).toBe('rgb(17, 17, 17)')
      }

      async function checkRedTitle(browser: Playwright) {
        await browser.elementByCss('#red-title')
        const titleColor = await browser.eval(() => {
          const el = document.querySelector('#red-title')
          return el ? window.getComputedStyle(el).color : ''
        })
        expect(titleColor).toBe('rgb(255, 0, 0)')
      }

      it('should have correct color on index page (on load)', async () => {
        const browser = await next.browser('/')
        try {
          await checkBlackTitle(browser)
        } finally {
          await browser.close()
        }
      })

      it('should have correct color on index page (on hover)', async () => {
        const browser = await next.browser('/')
        try {
          await checkBlackTitle(browser)
          await browser.elementByCss('#link-other').moveTo()
          await retry(async () => {
            await checkBlackTitle(browser)
          })
        } finally {
          await browser.close()
        }
      })
      ;(isNextStart ? it : it.skip)(
        'should not change color on hover',
        async () => {
          const browser = await next.browser('/')
          try {
            await checkBlackTitle(browser)
            await browser.elementByCss('#link-other').moveTo()
            await retry(async () => {
              await checkBlackTitle(browser)
            })
          } finally {
            await browser.close()
          }
        }
      )
      ;(isNextStart ? it : it.skip)(
        'should have correct CSS injection order',
        async () => {
          const browser = await next.browser('/')
          try {
            await checkBlackTitle(browser)

            const prevSiblingHref = await browser.eval(() => {
              const el = document.querySelector(
                'link[rel=stylesheet][data-n-p]'
              )?.previousSibling as Element | null
              return el?.getAttribute('href') ?? null
            })
            const currentPageHref = await browser.eval(() => {
              return document
                .querySelector('link[rel=stylesheet][data-n-p]')
                ?.getAttribute('href')
            })
            expect(prevSiblingHref).toBeDefined()
            expect(prevSiblingHref).toBe(currentPageHref)

            await browser.elementByCss('#link-other').click()
            await checkRedTitle(browser)

            const newPrevSibling = await browser.eval(() => {
              const el = document.querySelector('style[data-n-href]')
                ?.previousSibling as Element | null
              return el?.getAttribute('data-n-css') ?? null
            })
            const newPageHref = await browser.eval(() => {
              return document
                .querySelector('style[data-n-href]')
                ?.getAttribute('data-n-href')
            })
            expect(newPrevSibling).toBe('')
            expect(newPageHref).toBeDefined()
            expect(newPageHref).not.toBe(currentPageHref)

            await browser.elementByCss('#link-index').click()
            await checkBlackTitle(browser)

            const newPrevSibling2 = await browser.eval(() => {
              const el = document.querySelector('style[data-n-href]')
                ?.previousSibling as Element | null
              return el?.getAttribute('data-n-css') ?? null
            })
            const newPageHref2 = await browser.eval(() => {
              return document
                .querySelector('style[data-n-href]')
                ?.getAttribute('data-n-href')
            })
            expect(newPrevSibling2).toBe('')
            expect(newPageHref2).toBeDefined()
            expect(newPageHref2).toBe(currentPageHref)
          } finally {
            await browser.close()
          }
        }
      )

      it('should have correct color on index page (on nav from index)', async () => {
        const browser = await next.browser('/')
        try {
          await checkBlackTitle(browser)
          await browser.elementByCss('#link-other').click()

          await browser.elementByCss('#link-index')
          await checkRedTitle(browser)

          await browser.elementByCss('#link-index').click()
          await checkBlackTitle(browser)
        } finally {
          await browser.close()
        }
      })

      it('should have correct color on index page (on nav from other)', async () => {
        const browser = await next.browser('/other')
        try {
          await checkRedTitle(browser)
          await browser.elementByCss('#link-index').click()

          await browser.elementByCss('#link-other')
          await checkBlackTitle(browser)

          await browser.elementByCss('#link-other').click()
          await checkRedTitle(browser)
        } finally {
          await browser.close()
        }
      })
    }
  )
})
