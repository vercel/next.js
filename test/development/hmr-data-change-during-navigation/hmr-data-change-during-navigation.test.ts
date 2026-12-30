import type { Page, Route } from 'playwright'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('hmr-data-change-during-navigation', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it("refreshes a page's data when it changes while navigating to it", async () => {
    // Compile /p first so its server-side data is watched for changes.
    expect(await next.render('/p')).toContain('p one')

    let page!: Page
    let announced = false
    let held: (() => Promise<void>) | undefined

    const browser = await next.browser('/', {
      beforePageLoad(p) {
        page = p
        p.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (
              message.type === 'serverOnlyChanges' &&
              message.pages.includes('/p')
            ) {
              announced = true
            }
          })
        })
      },
    })

    await page.route(/\/_next\/data\/.*\/p\.json/, async (route: Route) => {
      if (held) return route.continue()
      // Fetch the pre-edit response now, then hold delivery until after the edit.
      const response = await route.fetch()
      held = () => route.fulfill({ response })
    })

    const original = await next.readFile('lib/p-data.ts')
    try {
      await browser.elementByCss('#to-p').click()
      await retry(async () => {
        expect(held).toBeDefined()
      })

      await next.patchFile('lib/p-data.ts', `export const data = 'p two'\n`)
      await retry(async () => {
        expect(announced).toBe(true)
      })

      await held!()
      await retry(async () => {
        expect(await browser.elementByCss('#p-data').text()).toBe('p two')
      })
    } finally {
      await next.patchFile('lib/p-data.ts', original)
      await browser.close()
    }
  })

  it("refreshes the current page's data when a change arrives during a canceled navigation", async () => {
    expect(await next.render('/b')).toContain('b')

    let page!: Page
    let announced = false
    let held: (() => Promise<void>) | undefined

    const browser = await next.browser('/', {
      beforePageLoad(p) {
        page = p
        p.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (
              message.type === 'serverOnlyChanges' &&
              message.pages.includes('/')
            ) {
              announced = true
            }
          })
        })
      },
    })

    expect(await browser.elementByCss('#a-data').text()).toBe('a one')
    await browser.eval('window.__noReload = true')

    await page.route(/\/_next\/data\/.*\/b\.json/, async (route: Route) => {
      const response = await route.fetch()
      held = () => route.fulfill({ response })
    })

    const original = await next.readFile('lib/a-data.ts')
    try {
      await browser.elementByCss('#to-b').click()
      await retry(async () => {
        expect(held).toBeDefined()
      })

      await next.patchFile('lib/a-data.ts', `export const data = 'a two'\n`)
      await retry(async () => {
        expect(announced).toBe(true)
      })

      // Cancel the in-flight navigation to /b with a replacement navigation
      // that aborts in routeChangeStart, leaving / displayed.
      await browser.elementByCss('#cancel-via-abort').click()

      await retry(async () => {
        expect(await browser.elementByCss('#a-data').text()).toBe('a two')
      })
      expect(await browser.eval('window.__noReload')).toBe(true)
    } finally {
      await held?.().catch(() => {})
      await next.patchFile('lib/a-data.ts', original)
      await browser.close()
    }
  })

  it("refreshes the current page's data after a shallow navigation cancels a pending navigation", async () => {
    await retry(async () => {
      expect(await next.render('/')).toContain('a one')
    })
    expect(await next.render('/b')).toContain('b')

    let page!: Page
    let announced = false
    let held: (() => Promise<void>) | undefined

    const browser = await next.browser('/', {
      beforePageLoad(p) {
        page = p
        p.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (
              message.type === 'serverOnlyChanges' &&
              message.pages.includes('/')
            ) {
              announced = true
            }
          })
        })
      },
    })

    expect(await browser.elementByCss('#a-data').text()).toBe('a one')
    await browser.eval('window.__noReload = true')

    await page.route(/\/_next\/data\/.*\/b\.json/, async (route: Route) => {
      const response = await route.fetch()
      held = () => route.fulfill({ response })
    })

    const original = await next.readFile('lib/a-data.ts')
    try {
      await browser.elementByCss('#to-b').click()
      await retry(async () => {
        expect(held).toBeDefined()
      })

      await next.patchFile('lib/a-data.ts', `export const data = 'a two'\n`)
      await retry(async () => {
        expect(announced).toBe(true)
      })

      // A shallow navigation cancels /b and completes on / without fetching data.
      await browser.elementByCss('#shallow').click()

      await retry(async () => {
        expect(await browser.elementByCss('#a-data').text()).toBe('a two')
      })
      expect(await browser.eval('window.__noReload')).toBe(true)
    } finally {
      await held?.().catch(() => {})
      await next.patchFile('lib/a-data.ts', original)
      await browser.close()
    }
  })

  it('does not trigger a spurious refresh on a cross-route shallow navigation', async () => {
    await retry(async () => {
      expect(await next.render('/p')).toContain('p one')
    })

    let page!: Page
    let announced = false
    let pDataRequests = 0
    const refreshLogs: string[] = []

    const browser = await next.browser('/', {
      beforePageLoad(p) {
        page = p
        p.on('console', (msg) => {
          if (msg.text().includes('Refreshing page data')) {
            refreshLogs.push(msg.text())
          }
        })
        p.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (
              message.type === 'serverOnlyChanges' &&
              message.pages.includes('/p')
            ) {
              announced = true
            }
          })
        })
      },
    })

    await page.route(/\/_next\/data\/.*\/p\.json/, async (route: Route) => {
      pDataRequests++
      return route.continue()
    })

    const original = await next.readFile('lib/p-data.ts')
    try {
      await next.patchFile('lib/p-data.ts', `export const data = 'p two'\n`)
      await retry(async () => {
        expect(announced).toBe(true)
      })

      // Cross-route navigation with `{ shallow: true }` still fetches `/p`'s
      // fresh data, so it should not schedule a redundant HMR refresh.
      await browser.elementByCss('#to-p-shallow').click()
      await retry(async () => {
        expect(await browser.elementByCss('#p-data').text()).toBe('p two')
      })

      // Flush macrotasks / frames so any spurious refresh would have started.
      await browser.eval(
        'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
      )

      expect(pDataRequests).toBe(1)
      expect(refreshLogs).toEqual([])
    } finally {
      await next.patchFile('lib/p-data.ts', original)
      await browser.close()
    }
  })

  it('still refreshes data after a hard navigation that does not unload the page', async () => {
    await retry(async () => {
      expect(await next.render('/')).toContain('a one')
    })

    let apiStatus: number | undefined

    const browser = await next.browser('/', {
      beforePageLoad(p) {
        p.on('response', (res) => {
          if (res.url().endsWith('/api/no-content')) {
            apiStatus = res.status()
          }
        })
      },
    })

    expect(await browser.elementByCss('#a-data').text()).toBe('a one')
    await browser.eval('window.__noReload = true')

    const original = await next.readFile('lib/a-data.ts')
    try {
      // Navigating to an API route triggers a hard navigation whose promise
      // never settles; a 204 response leaves the current document loaded.
      await browser.elementByCss('#to-api-204').click()
      await retry(async () => {
        expect(apiStatus).toBe(204)
      })

      await next.patchFile('lib/a-data.ts', `export const data = 'a two'\n`)
      await retry(async () => {
        expect(await browser.elementByCss('#a-data').text()).toBe('a two')
      })
      expect(await browser.eval('window.__noReload')).toBe(true)
    } finally {
      await next.patchFile('lib/a-data.ts', original)
      await browser.close()
    }
  })

  it("refreshes the current page's data when a change arrives during a non-unloading hard navigation", async () => {
    await retry(async () => {
      expect(await next.render('/')).toContain('a one')
    })

    let page!: Page
    let announced = false
    let apiStatus: number | undefined
    let held: (() => Promise<void>) | undefined

    const browser = await next.browser('/', {
      beforePageLoad(p) {
        page = p
        p.on('response', (res) => {
          if (res.url().endsWith('/api/no-content')) {
            apiStatus = res.status()
          }
        })
        p.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (
              message.type === 'serverOnlyChanges' &&
              message.pages.includes('/')
            ) {
              announced = true
            }
          })
        })
      },
    })

    expect(await browser.elementByCss('#a-data').text()).toBe('a one')
    await browser.eval('window.__noReload = true')

    await page.route(
      /\/_next\/static\/development\/_devPagesManifest\.json/,
      async (route: Route) => {
        if (held) return route.continue()
        const response = await route.fetch()
        held = () => route.fulfill({ response })
      }
    )

    const original = await next.readFile('lib/a-data.ts')
    try {
      await browser.elementByCss('#to-api-204').click()
      await retry(async () => {
        expect(held).toBeDefined()
      })

      await next.patchFile('lib/a-data.ts', `export const data = 'a two'\n`)
      await retry(async () => {
        expect(announced).toBe(true)
      })

      await held!()
      await retry(async () => {
        expect(apiStatus).toBe(204)
        expect(await browser.elementByCss('#a-data').text()).toBe('a two')
      })
      expect(await browser.eval('window.__noReload')).toBe(true)
    } finally {
      await held?.().catch(() => {})
      await next.patchFile('lib/a-data.ts', original)
      await browser.close()
    }
  })

  it('fetches fresh data when re-navigating to a page after a server-side change', async () => {
    await retry(async () => {
      expect(await next.render('/p')).toContain('p one')
    })

    let page!: Page
    let announced = false
    let held: (() => Promise<void>) | undefined

    const browser = await next.browser('/', {
      beforePageLoad(p) {
        page = p
        p.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (
              message.type === 'serverOnlyChanges' &&
              message.pages.includes('/p')
            ) {
              announced = true
            }
          })
        })
      },
    })

    await page.route(/\/_next\/data\/.*\/p\.json/, async (route: Route) => {
      if (held) return route.continue()
      // Hold the first pre-edit fetch while a second navigation to `/p` starts.
      const response = await route.fetch()
      held = () => route.fulfill({ response })
    })

    const original = await next.readFile('lib/p-data.ts')
    try {
      await browser.elementByCss('#to-p').click()
      await retry(async () => {
        expect(held).toBeDefined()
      })

      await next.patchFile('lib/p-data.ts', `export const data = 'p two'\n`)
      await retry(async () => {
        expect(announced).toBe(true)
      })

      // Re-navigate to `/p` while the first fetch is still in flight; it must
      // not reuse the pre-edit `sdc` promise and mark stale data as fresh.
      await browser.elementByCss('#to-p').click()
      await retry(async () => {
        expect(await browser.elementByCss('#p-data').text()).toBe('p two')
      })
    } finally {
      await held?.().catch(() => {})
      await next.patchFile('lib/p-data.ts', original)
      await browser.close()
    }
  })
})
