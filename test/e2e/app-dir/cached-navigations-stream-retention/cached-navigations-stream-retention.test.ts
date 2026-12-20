import { randomUUID } from 'node:crypto'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Page } from 'playwright'
import { createRouterAct } from 'router-act'

describe('cached-navigations-stream-retention', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('streams a large cached shell (>32 Flight chunks) and dynamic content on initial HTML and client navigation', async () => {
    const browser = await next.browser('/large-shell')

    expect(await browser.elementByCss('#shell-end').text()).toBe(
      'shell-complete'
    )
    const firstDynamic = await browser.elementByCss('#dynamic-content').text()
    expect(firstDynamic).toMatch(/^dynamic-ready:/)

    await browser.elementByCss('a[href="/hub"]').click()
    await retry(async () => {
      expect(await browser.elementByCss('h1').text()).toBe('Hub')
    })

    await browser.elementByCss('#go-large-shell').click()
    await retry(async () => {
      expect(await browser.elementByCss('#shell-end').text()).toBe(
        'shell-complete'
      )
      const secondDynamic = await browser
        .elementByCss('#dynamic-content')
        .text()
      expect(secondDynamic).toMatch(/^dynamic-ready:/)
      expect(secondDynamic).not.toBe(firstDynamic)
    })
  })

  // Cached navigation shell reuse via stageByteLengths is production-only.
  // @force-gate prod
  it('reuses the full >32-chunk cached shell from stageByteLengths before dynamic RSC resolves', async () => {
    let page: Page | undefined
    const browser = await next.browser('/large-shell', {
      beforePageLoad(browserPage: Page) {
        page = browserPage
      },
    })
    if (!page) {
      throw new Error('The browser page was not initialized')
    }

    expect(await browser.elementByCss('#shell-end:visible').text()).toBe(
      'shell-complete'
    )
    const firstDynamic = await browser
      .elementByCss('#dynamic-content:visible')
      .text()
    expect(firstDynamic).toMatch(/^dynamic-ready:/)

    await browser.elementByCss('a[href="/hub"]').click()
    await retry(async () => {
      expect(await browser.elementByCss('h1').text()).toBe('Hub')
    })

    const act = createRouterAct(page)
    await act(async () => {
      await act(() => browser.elementByCss('#go-large-shell').click(), {
        includes: 'dynamic-ready:',
        block: true,
      })

      // The full >32-chunk cached shell (including #shell-end) must be
      // displayed immediately from the cached stageByteLengths cut while the
      // dynamic Suspense boundary shows its fallback.
      expect(await browser.hasElementByCss('#shell-end:visible')).toBe(true)
      expect(await browser.elementByCss('#shell-end:visible').text()).toBe(
        'shell-complete'
      )
      expect(
        await browser.elementByCss('#dynamic-fallback:visible').text()
      ).toBe('Loading dynamic...')
      expect(await browser.hasElementByCss('#dynamic-content:visible')).toBe(
        false
      )
    })

    const secondDynamic = await browser
      .elementByCss('#dynamic-content:visible')
      .text()
    expect(secondDynamic).toMatch(/^dynamic-ready:/)
    expect(secondDynamic).not.toBe(firstDynamic)
  })

  // React Flight's emitTypedArrayChunk copies >4096-byte TypedArrays when
  // ArrayBuffer.prototype.detached is absent (Node 20), which detaches the
  // WeakRef from the streamed chunk. Skip explicitly on runtimes without it
  // instead of bypassing the assertion inside the test body.
  const describeWithDetachedArrayBuffer =
    'detached' in ArrayBuffer.prototype ? describe : describe.skip

  describeWithDetachedArrayBuffer('in-flight stream GC release', () => {
    // Requires local next start with single-process V8 GC and an in-memory gate.
    // @force-gate start
    it('releases already-flushed RSC Flight chunks for GC while a later Suspense boundary is still pending', async () => {
      const id = randomUUID()
      const browser = await next.browser(`/hub?id=${id}`)

      await browser.elementByCss('#go-stream-retention').click()

      try {
        // Wait until the early binary chunk has streamed through the RSC
        // response and rendered in the browser while HeldTail is still open.
        await retry(async () => {
          expect(await browser.elementByCss('#early-binary').text()).toBe(
            `binary:${id}:16384`
          )
          expect(await browser.elementByCss('#tail-fallback').text()).toBe(
            'Holding tail...'
          )
        })

        // While the RSC response stream is still open waiting on HeldTail, the
        // already-flushed 16KB ArrayBuffer must not be retained by an undisposed
        // ReplayableNodeStream._chunks buffer.
        await retry(async () => {
          const res = await next.fetch(
            `/api/stream-retention?id=${id}&action=gc-check`
          )
          const data = (await res.json()) as {
            found: boolean
            collected?: boolean
          }
          expect(data.found).toBe(true)
          expect(data.collected).toBe(true)
        })
      } finally {
        await next.fetch(`/api/stream-retention?id=${id}&action=release`)
      }

      await retry(async () => {
        expect(await browser.elementByCss('#tail-done').text()).toBe(
          `tail:${id}`
        )
      })
    })
  })
})
