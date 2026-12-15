/* eslint-disable jest/no-standalone-expect */

import cheerio from 'cheerio'
import { isNextDev, isNextStart, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'

describe('Ordering with Global CSS and Modules', () => {
  describe('useLightningcss(true)', () => {
    const { next } = nextTestSetup({
      files: path.join(__dirname, 'fixtures', 'global-and-module-ordering'),
      nextConfig: {
        experimental: {
          useLightningcss: true,
        },
      },
    })

    ;(isNextDev ? it : it.skip)(
      'should not execute scripts in any order',
      async () => {
        const content = await next.render('/')
        const $ = cheerio.load(content)

        let asyncCount = 0
        let totalCount = 0
        for (const script of $('script').toArray()) {
          ++totalCount
          if ('async' in script.attribs) {
            ++asyncCount
          }
        }

        expect(asyncCount).toBe(0)
        expect(totalCount).not.toBe(0)
      }
    )

    it('should have the correct color (css ordering)', async () => {
      const browser = await next.browser('/')

      const currentColor = await browser.eval(() => {
        const el = document.querySelector('#blueText')
        return el ? window.getComputedStyle(el).color : ''
      })
      expect(currentColor).toMatchInlineSnapshot(`"rgb(0, 0, 255)"`)
      await browser.close()
    })
    ;(isNextDev ? it : it.skip)(
      'should have the correct color (css ordering) during hot reloads',
      async () => {
        const browser = await next.browser('/')

        try {
          const blueColor = await browser.eval(() => {
            const el = document.querySelector('#blueText')
            return el ? window.getComputedStyle(el).color : ''
          })
          expect(blueColor).toMatchInlineSnapshot(`"rgb(0, 0, 255)"`)

          const yellowColor = await browser.eval(() => {
            const el = document.querySelector('#yellowText')
            return el ? window.getComputedStyle(el).color : ''
          })
          expect(yellowColor).toMatchInlineSnapshot(`"rgb(255, 255, 0)"`)

          await next.patchFile(
            'pages/index.module.css',
            (c) => (c ?? '').replace('color: yellow;', 'color: rgb(1, 1, 1);'),
            async () => {
              await retry(async () => {
                const c = await browser.eval(() => {
                  const el = document.querySelector('#yellowText')
                  return el ? window.getComputedStyle(el).color : ''
                })
                expect(c).toBe('rgb(1, 1, 1)')
              })
              await retry(async () => {
                const c = await browser.eval(() => {
                  const el = document.querySelector('#blueText')
                  return el ? window.getComputedStyle(el).color : ''
                })
                expect(c).toBe('rgb(0, 0, 255)')
              })
            }
          )
        } finally {
          await browser.close()
        }
      }
    )
    ;(isNextStart ? it : it.skip)('should have compiled successfully', () => {
      expect(next.cliOutput).toMatch(/Compiled successfully/)
    })
  })

  describe('useLightningcss(false)', () => {
    const { next } = nextTestSetup({
      files: path.join(__dirname, 'fixtures', 'global-and-module-ordering'),
      nextConfig: {
        experimental: {
          useLightningcss: false,
        },
      },
    })

    ;(isNextDev ? it : it.skip)(
      'should not execute scripts in any order',
      async () => {
        const content = await next.render('/')
        const $ = cheerio.load(content)

        let asyncCount = 0
        let totalCount = 0
        for (const script of $('script').toArray()) {
          ++totalCount
          if ('async' in script.attribs) {
            ++asyncCount
          }
        }

        expect(asyncCount).toBe(0)
        expect(totalCount).not.toBe(0)
      }
    )

    it('should have the correct color (css ordering)', async () => {
      const browser = await next.browser('/')

      const currentColor = await browser.eval(() => {
        const el = document.querySelector('#blueText')
        return el ? window.getComputedStyle(el).color : ''
      })
      expect(currentColor).toMatchInlineSnapshot(`"rgb(0, 0, 255)"`)
      await browser.close()
    })
    ;(isNextDev ? it : it.skip)(
      'should have the correct color (css ordering) during hot reloads',
      async () => {
        const browser = await next.browser('/')

        try {
          const blueColor = await browser.eval(() => {
            const el = document.querySelector('#blueText')
            return el ? window.getComputedStyle(el).color : ''
          })
          expect(blueColor).toMatchInlineSnapshot(`"rgb(0, 0, 255)"`)

          const yellowColor = await browser.eval(() => {
            const el = document.querySelector('#yellowText')
            return el ? window.getComputedStyle(el).color : ''
          })
          expect(yellowColor).toMatchInlineSnapshot(`"rgb(255, 255, 0)"`)

          await next.patchFile(
            'pages/index.module.css',
            (c) => (c ?? '').replace('color: yellow;', 'color: rgb(1, 1, 1);'),
            async () => {
              await retry(async () => {
                const c = await browser.eval(() => {
                  const el = document.querySelector('#yellowText')
                  return el ? window.getComputedStyle(el).color : ''
                })
                expect(c).toBe('rgb(1, 1, 1)')
              })
              await retry(async () => {
                const c = await browser.eval(() => {
                  const el = document.querySelector('#blueText')
                  return el ? window.getComputedStyle(el).color : ''
                })
                expect(c).toBe('rgb(0, 0, 255)')
              })
            }
          )
        } finally {
          await browser.close()
        }
      }
    )
    ;(isNextStart ? it : it.skip)('should have compiled successfully', () => {
      expect(next.cliOutput).toMatch(/Compiled successfully/)
    })
  })
})
