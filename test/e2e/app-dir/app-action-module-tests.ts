import type { setupAppActionTest } from './app-action-test-setup'
import { waitForRedbox, retry, getRedboxSource } from 'next-test-utils'
import fs from 'node:fs/promises'
import { join } from 'node:path'

export function registerActionModuleTests({
  next,
  isNextDev,
  isTurbopack,
}: ReturnType<typeof setupAppActionTest>) {
  if (isNextDev) {
    describe('"use server" export values', () => {
      it('should error when exporting non async functions at build time', async () => {
        const filePath = 'app/server/actions.js'
        const origContent = await next.readFile(filePath)

        try {
          const browser = await next.browser('/server')

          const cnt = await browser.elementByCss('h1').text()
          expect(cnt).toBe('0')

          // This can be caught by SWC directly
          await next.patchFile(
            filePath,
            origContent + '\n\nexport const foo = 1'
          )

          await waitForRedbox(browser)
          expect(await getRedboxSource(browser)).toContain(
            'Only async functions are allowed to be exported in a "use server" file.'
          )
        } finally {
          await next.patchFile(filePath, origContent)
        }
      })
    })

    describe('HMR', () => {
      it('should support updating the action', async () => {
        const filePath = 'app/server/actions-3.js'
        const origContent = await next.readFile(filePath)

        try {
          const browser = await next.browser('/server')

          const cnt = await browser.elementById('count').text()
          expect(cnt).toBe('0')

          await browser.elementByCss('#inc').click()
          await retry(async () => {
            expect(await browser.elementById('count').text()).toBe('1')
          })

          await next.patchFile(
            filePath,
            origContent.replace('return value + 1', 'return value + 1000')
          )

          await retry(async () => {
            await browser.elementByCss('#inc').click()
            await browser.waitForIdleNetwork()
            const val = Number(await browser.elementById('count').text())
            // An unrelated Fast Refresh can reload the page while the test is
            // running, resetting the counter before the updated action runs.
            expect(val).toBeGreaterThanOrEqual(1000)
          }, 10_000)
        } finally {
          await next.patchFile(filePath, origContent)
        }
      })
    })

    it('should bundle external libraries if they are on the action layer', async () => {
      await next.fetch('/client')
      const pageBundle = await fs.readFile(
        join(next.testDir, next.distDir, 'server', 'app', 'client', 'page.js'),
        { encoding: 'utf8' }
      )
      if (isTurbopack) {
        const chunkPaths = pageBundle.matchAll(/R\.c\("([^"]*)"\)/g)
        const reads = [...chunkPaths].map(async (match) => {
          const bundle = await fs.readFile(
            join(next.testDir, next.distDir, ...match[1].split(/[\\/]/g)),
            { encoding: 'utf8' }
          )
          return bundle.includes('node_modules/nanoid/index.js')
        })

        expect(await Promise.all(reads)).toContain(true)
      } else {
        expect(pageBundle).toContain('node_modules/nanoid/index.js')
      }
    })
  }

  describe('encryption', () => {
    it('should send encrypted values from the closed over closure', async () => {
      const res = await next.fetch('/encryption')
      const html = await res.text()
      expect(html).not.toContain('qwerty123')
      expect(html).not.toContain('some-module-level-encryption-value')
    })

    it('should be able to resolve other server actions and client components', async () => {
      const browser = await next.browser('/encryption')
      expect(await browser.elementByCss('p').text()).toBe('initial')
      await browser.elementByCss('button').click()

      await retry(async () => {
        expect(await browser.elementByCss('p').text()).toBe('hello from client')
      })
    })
  })

  describe('server actions render client components', () => {
    describe('server component imported action', () => {
      it('should support importing client components from actions', async () => {
        const browser = await next.browser(
          '/server/action-return-client-component'
        )
        expect(
          await browser
            .elementByCss('#trigger-component-load')
            .click()
            .waitForElementByCss('#client-component')
            .text()
        ).toBe('Hello World')
      })
    })

    // Server Component -> Client Component -> Server Action (imported from client component) -> Import Client Component is not not supported yet.
    describe.skip('client component imported action', () => {
      it('should support importing client components from actions', async () => {
        const browser = await next.browser(
          '/client/action-return-client-component'
        )
        expect(
          await browser
            .elementByCss('#trigger-component-load')
            .click()
            .waitForElementByCss('#client-component')
            .text()
        ).toBe('Hello World')
      })
    })
  })
}
