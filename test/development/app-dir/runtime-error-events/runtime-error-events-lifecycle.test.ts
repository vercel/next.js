import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { chromium, firefox, webkit } from 'playwright'
import type { RuntimeErrorStateMessage } from 'next/dist/server/dev/hot-reloader-types'
import { observe, waitForError } from './runtime-error-events.util'

describe('runtime-error-events', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    nextConfig: { experimental: { exposeRuntimeErrorsToHMR: true } },
  })

  it('pushes an initial render failure and resends it after reconnecting', async () => {
    const observer = await observe(next.url)
    try {
      let reconnect!: () => void
      const browser = await next.browser('/initial', {
        beforePageLoad(page) {
          return page.routeWebSocket(/\/_next\/hmr/, (client) => {
            const server = client.connectToServer()
            reconnect = () => {
              void server.close()
            }
          })
        },
      })
      const state = await waitForError(
        observer,
        '/initial',
        'initial render failed',
        'default-global'
      )
      expect(state.htmlRequestId).toBe(
        await browser.eval(() => Reflect.get(self, '__next_r'))
      )
      expect(
        state.errors.find((error) => error.message === 'initial render failed')!
          .stack
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            file: expect.stringContaining('app/initial/page.tsx'),
          }),
        ])
      )
      await retry(async () => {
        expect(
          await browser.elementByCss('html#__next_error__ h1').text()
        ).toBe('This page couldn’t load')
      })
      const previousCount = observer.messages.length
      reconnect()
      await retry(() => {
        expect(observer.messages.slice(previousCount)).toContainEqual(
          expect.objectContaining({
            htmlRequestId: state.htmlRequestId,
            pathname: '/initial',
            errors: expect.arrayContaining([
              expect.objectContaining({
                message: 'initial render failed',
                boundary: expect.objectContaining({ kind: 'default-global' }),
              }),
            ]),
          })
        )
      })
    } finally {
      observer.close()
    }
  })

  // Keep other /events cases in a separate fixture so they cannot add previews.
  it('identifies two previews at the same pathname and replays state to late observers', async () => {
    const browserName = (process.env.BROWSER_NAME || 'chrome').toLowerCase()
    const browserType =
      browserName === 'safari'
        ? webkit
        : browserName === 'firefox'
          ? firefox
          : chromium
    const browser = await browserType.launch({
      headless: !!process.env.HEADLESS,
    })
    const firstContext = await browser.newContext()
    const secondContext = await browser.newContext()
    const observer = await observe(next.url)
    let lateObserver: Awaited<ReturnType<typeof observe>> | undefined
    try {
      const first = await firstContext.newPage()
      const second = await secondContext.newPage()
      await first.goto(`${next.url}/events`)
      await second.goto(`${next.url}/events`)
      const firstId = await first.evaluate(() => Reflect.get(self, '__next_r'))
      const secondId = await second.evaluate(() =>
        Reflect.get(self, '__next_r')
      )
      expect(firstId).not.toBe(secondId)
      await first.locator('#event').click()
      await second.locator('#rejection').click()
      await retry(() => {
        for (const [id, message] of [
          [firstId, 'event failed'],
          [secondId, 'rejection failed'],
        ]) {
          expect(observer.messages).toContainEqual(
            expect.objectContaining({
              pathname: '/events',
              htmlRequestId: id,
              errors: expect.arrayContaining([
                expect.objectContaining({ message }),
              ]),
            })
          )
        }
      })
      lateObserver = await observe(next.url)
      expect(
        new Set(
          lateObserver.messages
            .filter((state) => state.pathname === '/events')
            .map((state) => state.htmlRequestId)
        )
      ).toEqual(new Set([firstId, secondId]))
      const disconnectOffset = observer.messages.length
      await firstContext.close()
      await retry(() => {
        expect(observer.messages.slice(disconnectOffset)).toContainEqual(
          expect.objectContaining({ htmlRequestId: firstId, errors: [] })
        )
      })
      lateObserver.close()
      lateObserver = await observe(next.url)
      expect(
        lateObserver.messages.filter((state) => state.htmlRequestId === firstId)
      ).toEqual([])
      expect(lateObserver.messages).toContainEqual(
        expect.objectContaining({
          htmlRequestId: secondId,
          errors: expect.arrayContaining([
            expect.objectContaining({ message: 'rejection failed' }),
          ]),
        })
      )
    } finally {
      observer.close()
      lateObserver?.close()
      await browser.close()
    }
  })
  it('clears reported errors after an edit', async () => {
    const observer = await observe(next.url)
    const original = await next.readFile('app/render/page.tsx')
    try {
      const browser = await next.browser('/render')
      await browser.elementByCss('#throw').click()
      const state = await waitForError(
        observer,
        '/render',
        'render failed',
        'default-global'
      )
      const previousCount = observer.messages.length
      await next.patchFile(
        'app/render/page.tsx',
        original.replace(
          "throw new Error('render failed')",
          'return <p id="fixed">Fixed</p>'
        )
      )
      await retry(() => {
        expect(observer.messages.slice(previousCount)).toContainEqual(
          expect.objectContaining({ clientId: state.clientId, errors: [] })
        )
      })
      await retry(async () => {
        expect(
          await browser.eval(
            () =>
              document.querySelector('#fixed')?.textContent ||
              document.querySelector('#throw')?.textContent
          )
        ).toMatch(/Fixed|Throw/)
      })
    } finally {
      observer.close()
      await next.patchFile('app/render/page.tsx', original)
    }
  })

  it('clears server-only errors without reloading the document', async () => {
    const fixturePath = 'app/server-console/content.tsx'
    const original = await next.readFile(fixturePath)
    const observer = await observe(next.url)
    let browser: Awaited<ReturnType<typeof next.browser>> | undefined
    let lateObserver: Awaited<ReturnType<typeof observe>> | undefined
    try {
      const preview = await next.browser('/server-console')
      browser = preview
      const state = await waitForError(
        observer,
        '/server-console',
        'server console failed',
        undefined
      )
      const documentId = await preview.eval(() => Reflect.get(self, '__next_r'))
      const previousCount = observer.messages.length
      await next.patchFile(
        fixturePath,
        original
          .replace("error !== 'disabled'", "error === 'recur'")
          .replace('Before edit', 'After edit')
      )
      await retry(async () => {
        expect(await preview.elementByCss('#content').text()).toBe('After edit')
        expect(observer.messages.slice(previousCount)).toContainEqual(
          expect.objectContaining({ clientId: state.clientId, errors: [] })
        )
      })
      expect(await preview.eval(() => Reflect.get(self, '__next_r'))).toBe(
        documentId
      )
      lateObserver = await observe(next.url)
      expect(
        lateObserver.messages.filter(
          (message) => message.htmlRequestId === documentId
        )
      ).toEqual([])

      // Clearing must also reset deduplication so the same error can recur.
      // Trigger it with client navigation so a second edit does not depend on
      // bundler-specific reload behavior.
      const clearedCount = observer.messages.length
      await preview.elementByCss('#recur').click()
      await retry(async () => {
        const currentDocumentId = await preview.eval(() =>
          Reflect.get(self, '__next_r')
        )
        expect(observer.messages.slice(clearedCount)).toContainEqual(
          expect.objectContaining({
            pathname: '/server-console/recur',
            htmlRequestId: currentDocumentId,
            errors: expect.arrayContaining([
              expect.objectContaining({ message: 'server console failed' }),
            ]),
          })
        )
      })
    } finally {
      observer.close()
      lateObserver?.close()
      try {
        await browser?.close()
      } finally {
        await next.patchFile(fixturePath, original)
      }
    }
  })
  it('republishes current state after client navigation', async () => {
    const observer = await observe(next.url)
    try {
      const browser = await next.browser('/navigation/next')
      await browser.loadPage(`${next.url}/navigation`)
      const marker = await browser.eval(() => {
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        ;(window as any).__navigationMarker = Math.random()
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        return (window as any).__navigationMarker
      })
      await browser.elementByCss('#log').click()
      const initial = await waitForError(
        observer,
        '/navigation',
        'navigation error',
        undefined
      )
      observer.messages.length = 0
      await browser.eval(() => document.getElementById('navigate')!.click())
      await retry(() => {
        expect(observer.messages).toContainEqual(
          expect.objectContaining({
            pathname: '/navigation/next',
            clientId: initial.clientId,
            errors: expect.arrayContaining([
              expect.objectContaining({ message: 'navigation error' }),
            ]),
          })
        )
      })
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      expect(await browser.eval(() => (window as any).__navigationMarker)).toBe(
        marker
      )
    } finally {
      observer.close()
    }
  })
  it('republishes an unchanged empty snapshot on navigation', async () => {
    const observer = await observe(next.url)
    try {
      const browser = await next.browser('/navigation')
      let initial: RuntimeErrorStateMessage | undefined
      await retry(() => {
        initial = observer.messages.find(
          (state) =>
            state.pathname === '/navigation' && state.errors.length === 0
        )
        expect(initial).toBeDefined()
      })
      observer.messages.length = 0
      await browser.elementByCss('#navigate').click()
      await retry(() => {
        expect(observer.messages).toContainEqual(
          expect.objectContaining({
            pathname: '/navigation/next',
            clientId: initial!.clientId,
            errors: [],
          })
        )
      })
    } finally {
      observer.close()
    }
  })
})
