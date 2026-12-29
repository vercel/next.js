import type { Page, Route } from 'playwright'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('hmr-data-change-before-hydration', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it("refreshes a page's data when a server-only change arrives before hydration", async () => {
    // Compile / first so its server-side data is watched for changes.
    expect(await next.render('/')).toContain('one')

    let page!: Page
    let connected = false
    let announced = false
    let holdScript = true
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })

    const browser = await next.browser('/', {
      waitHydration: false,
      waitUntil: 'commit',
      beforePageLoad(p) {
        page = p
        p.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (
              message.type === 'sync' ||
              message.type === 'turbopack-connected'
            ) {
              connected = true
            }
            if (
              message.type === 'serverOnlyChanges' &&
              message.pages.includes('/')
            ) {
              announced = true
            }
          })
        })
        p.route(
          (url) =>
            url.pathname.includes('/_next/static/chunks/') &&
            /pages[/_]index[._]/.test(url.pathname),
          async (route: Route) => {
            if (holdScript) {
              await released
            }
            await route.continue()
          }
        )
      },
    })

    const isHydrated = () =>
      page.evaluate(() =>
        Boolean(
          (window as Window & { next?: { router?: unknown } }).next?.router
        )
      )

    const original = await next.readFile('lib/data.ts')
    try {
      await retry(async () => {
        expect(await page.locator('#data').textContent()).toBe('one')
        expect(connected).toBe(true)
      })
      // Confirm the page has not hydrated while its entry script is held.
      expect(await isHydrated()).toBe(false)

      await next.patchFile('lib/data.ts', `export const data = 'two'\n`)
      await retry(async () => {
        expect(announced).toBe(true)
      })

      holdScript = false
      release()

      await retry(async () => {
        expect(await isHydrated()).toBe(true)
        expect(await page.locator('#data').textContent()).toBe('two')
      })
    } finally {
      holdScript = false
      release()
      await next.patchFile('lib/data.ts', original)
      await browser.close()
    }
  })

  it('reloads a page when a middleware change arrives before hydration', async () => {
    await retry(async () => {
      expect(await next.render('/')).toContain('mw one')
    })

    let page!: Page
    let connected = false
    let announced = false
    let holdScript = true
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })

    const browser = await next.browser('/', {
      waitHydration: false,
      waitUntil: 'commit',
      beforePageLoad(p) {
        page = p
        p.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (
              message.type === 'sync' ||
              message.type === 'turbopack-connected'
            ) {
              connected = true
            }
            if (message.type === 'middlewareChanges') {
              announced = true
            }
          })
        })
        p.route(
          (url) =>
            url.pathname.includes('/_next/static/chunks/') &&
            /pages[/_]index[._]/.test(url.pathname),
          async (route: Route) => {
            if (holdScript) {
              await released
            }
            await route.continue()
          }
        )
      },
    })

    const original = await next.readFile('proxy.ts')
    try {
      await retry(async () => {
        expect(await page.locator('#mw').textContent()).toBe('mw one')
        expect(connected).toBe(true)
      })
      expect(
        await page.evaluate(() =>
          Boolean(
            (window as Window & { next?: { router?: unknown } }).next?.router
          )
        )
      ).toBe(false)

      await next.patchFile('proxy.ts', original.replace('mw one', 'mw two'))
      await retry(async () => {
        expect(announced).toBe(true)
      })

      holdScript = false
      release()

      await retry(async () => {
        expect(await page.locator('#mw').textContent()).toBe('mw two')
      })
    } finally {
      holdScript = false
      release()
      await next.patchFile('proxy.ts', original)
      await browser.close()
    }
  })
})
