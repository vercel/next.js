import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const expected =
  'child:client-and-worker:worker-only:ping|parent:client-and-worker:worker-only:via-worker1'

describe('self-referencing web workers', () => {
  const { next, isTurbopack } = nextTestSetup({ files: __dirname })

  it('reports only loaded JS chunk paths in the browser runtime', async () => {
    const browser = await next.browser('/')
    // The page imports a stylesheet; make sure it is applied so the assertion
    // below shows CSS chunks are excluded rather than simply not loaded yet.
    await retry(async () => {
      expect(
        await browser.elementByCss('#shared').getComputedCss('color')
      ).toBe('rgb(18, 52, 86)')
    })
    await browser.elementByCss('#inspect-chunks').click()
    const paths = await browser.elementByCss('#loaded-chunk-paths').text()
    if (isTurbopack) {
      const entries = paths.split(',').filter(Boolean)
      expect(entries.length).toBeGreaterThan(0)
      expect(entries.filter((path) => !path.endsWith('.js'))).toEqual([])
    } else {
      expect(paths).toBe('unavailable')
    }
  })

  for (const [kind, button] of [
    ['co-located', '#inline'],
    ['separate module', '#separate'],
  ] as const) {
    it(`roundtrips through a self-spawning ${kind} worker`, async () => {
      const browser = await next.browser('/')
      expect(await browser.elementByCss('#shared').text()).toBe(
        'client-and-worker'
      )
      expect(await browser.elementByCss('#response').text()).toBe('idle')

      await browser.elementByCss(button).click()
      await retry(async () => {
        expect(await browser.elementByCss('#response').text()).toBe(expected)
      })
    })
  }

  it('roundtrips through a nested worker spawned from an async chunk', async () => {
    const browser = await next.browser('/')
    await browser.elementByCss('#async-nested').click()
    await retry(async () => {
      expect(await browser.elementByCss('#response').text()).toBe(
        'nested:async-only:ping:async-only|parent:via-async'
      )
    })
  })

  // Both workers load the same async chunk, which spawns a nested worker using
  // a module that only the second worker imports. Created from the first
  // worker, the nested worker must still get that module.
  it.each([
    ['partial-w1', 'w1:partial-shared:partial-shared:nested:w2-only'],
    ['partial-w2', 'w2:partial-shared:w2-only:partial-shared:nested:w2-only'],
  ])(
    'roundtrips through a nested worker from an async chunk shared by workers (%s)',
    async (button, expected) => {
      const browser = await next.browser('/partial')
      await browser.elementByCss(`#${button}`).click()
      await retry(async () => {
        expect(await browser.elementByCss('#partial-response').text()).toBe(
          expected
        )
      })
    }
  )

  // A SharedWorker instance is identified by its URL, which carries the
  // worker's chunk list, so creators in different chunk groups must build the
  // same URL. Both creators here are pages: Chromium doesn't expose
  // `SharedWorker` inside dedicated workers, so a worker creator can't be
  // exercised in the browser. The snapshot test
  // `turbopack-tests/tests/snapshot/workers/shared-from-worker` pins the
  // chunk list for a module that creates the shared worker from both a page
  // and a worker.
  it('connects creators in different chunk groups to one SharedWorker', async () => {
    // Compile the frame's route first: in webpack dev, compiling it while
    // `/shared-a` is open reloads that page.
    await next.render('/shared-b')
    const browser = await next.browser('/shared-a')
    await browser.elementByCss('#connect-a').click()
    await retry(async () => {
      expect(await browser.elementByCss('#shared-a').text()).toBe(
        'client-and-worker:1'
      )
    })

    await browser.elementByCss('#show-frame').click()
    // The frame's route may still be compiling or hydrating (and may reload),
    // so look the frame up again and click until it connects (but only while
    // it hasn't, to connect exactly once).
    await retry(
      async () => {
        const contentFrame = await (
          await browser.elementByCss('#frame-b')
        ).contentFrame()
        const text = await contentFrame
          .locator('#shared-b')
          .textContent({ timeout: 1_000 })
        if (text === 'idle') {
          // The dev overlay can cover the button in the small frame.
          await contentFrame
            .locator('#connect-b')
            .dispatchEvent('click', undefined, { timeout: 1_000 })
        }
        expect(
          await contentFrame
            .locator('#shared-b')
            .textContent({ timeout: 1_000 })
        ).toBe('client-and-worker:2')
      },
      30_000,
      2_000
    )
    await retry(async () => {
      expect(await browser.elementByCss('#shared-a').text()).toBe(
        'client-and-worker:2'
      )
    })
  })
})
