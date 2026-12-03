import { readLayoutShifts } from '@next/playwright'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Page } from 'playwright'

describe('readLayoutShifts', () => {
  const { next } = nextTestSetup({ files: __dirname })

  async function openPage() {
    let page!: Page
    await next.browser('/', {
      beforePageLoad(p) {
        page = p
      },
    })
    return page
  }

  it('keeps buffered shifts across a same-document navigation but not a full navigation', async () => {
    const page = await openPage()
    const supported = await page.evaluate(() =>
      PerformanceObserver.supportedEntryTypes.includes('layout-shift')
    )
    if (!supported) {
      expect(await readLayoutShifts(page)).toEqual({
        supported: false,
        maxSessionScore: null,
        entries: [],
      })
      return
    }

    // Paint the original position before pushing the cart down by 80px.
    await page.locator('#spacer').evaluate(
      (spacer: HTMLElement) =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              spacer.style.height = '80px'
              resolve()
            })
          )
        )
    )
    const cartShift = await retry(async () => {
      const report = await readLayoutShifts(page)
      if (!report.supported) throw new Error('Expected layout-shift support')
      const score: number = report.maxSessionScore
      expect(score).toBeGreaterThan(0)
      const entry = report.entries.find((entry) =>
        entry.moved.some(
          (node) =>
            node.element?.endsWith('aside:nth-of-type(1)') &&
            node.to.y - node.from.y === 80
        )
      )
      expect(entry).toBeDefined()
      return entry!
    })

    await page.evaluate(() => {
      window.location.hash = 'cart'
    })
    expect((await readLayoutShifts(page)).entries).toContainEqual(cartShift)
    await page.reload()
    const afterReload = await readLayoutShifts(page)
    expect(afterReload.supported).toBe(true)
    expect(afterReload.entries).not.toContainEqual(cartShift)
  })

  it('excludes recent input and splits sessions at the one- and five-second boundaries', async () => {
    const page = await openPage()
    // Supply exact browser timestamps without making CI wait on wall-clock time.
    await page.evaluate(() => {
      Object.defineProperty(window, 'PerformanceObserver', {
        value: class {
          static get supportedEntryTypes() {
            return ['layout-shift']
          }
          observe() {}
          disconnect() {}
          takeRecords() {
            return [
              ...[0, 900, 1800, 2700, 3600, 4500].map((startTime) => ({
                startTime,
                value: 0.125,
                hadRecentInput: false,
              })),
              { startTime: 5000, value: 0.5, hadRecentInput: false },
              { startTime: 5390, value: 1, hadRecentInput: true },
              { startTime: 6000, value: 0.5, hadRecentInput: false },
            ]
          }
        },
      })
    })
    const report = await readLayoutShifts(page)
    expect(report.maxSessionScore).toBe(0.75)
    expect(report.entries).toContainEqual({
      atMs: 5390,
      score: 1,
      hadRecentInput: true,
      moved: [],
    })
  })

  it('distinguishes an unsupported browser from a measured score of zero', async () => {
    const page = await openPage()
    await page.evaluate(() => {
      Object.defineProperty(PerformanceObserver, 'supportedEntryTypes', {
        value: ['paint'],
      })
    })
    const report = await readLayoutShifts(page)
    expect(report).toEqual({
      supported: false,
      maxSessionScore: null,
      entries: [],
    })
    if (!report.supported) {
      const score: null = report.maxSessionScore
      expect(score).toBeNull()
    }
  })
})
