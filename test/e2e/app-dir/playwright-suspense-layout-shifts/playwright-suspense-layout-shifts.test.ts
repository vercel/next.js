import { nextTestSetup, isNextDev } from 'e2e-utils'
import { suspenseLayoutShifts } from '@next/playwright'
import type * as Playwright from 'playwright'

describe('playwright-suspense-layout-shifts', () => {
  // The app does not enable `experimental.suspenseLayoutShiftWarning`: the
  // helper brings the detector to the page, in development and in a build.
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // The helper takes a native Playwright page, as in a user's own test.
  async function openPage(): Promise<Playwright.Page> {
    let page: Playwright.Page
    await next.browser('/', {
      beforePageLoad(p) {
        page = p
      },
    })
    return page!
  }

  it('returns the boundary whose content moved what follows it', async () => {
    const page = await openPage()

    const shifts = await suspenseLayoutShifts(page, async () => {
      await page.goto(next.url + '/shift')
    })

    expect(shifts).toHaveLength(1)
    expect(shifts[0]).toMatchObject({
      fallback: '<ul.fallback>',
      fallbackHeight: 600,
      contentHeight: 200,
      parent: '<main>',
      content: '<ul#rows>',
      movement: { element: '<footer#footer>', by: -400 },
    })
    expect(shifts[0].fallbackHTML).toStartWith('<ul class="fallback"')
    expect(shifts[0].message).toContain(
      'Fallback <ul.fallback> in <main> 600px → 200px, replaced by <ul#rows>. <footer#footer> moved 400px up.'
    )
    if (isNextDev) {
      // The component and the line are React's development records.
      expect(shifts[0].boundary).toBe('<Page> "Rows"')
      expect(shifts[0].boundarySource).toMatch(/app\/shift\/page\.tsx:\d+$/)
    } else {
      expect(shifts[0].boundary).toBe('"Rows"')
      expect(shifts[0].boundarySource).toBeUndefined()
    }
  })

  it('returns nothing when the fallback reserves the height of the content', async () => {
    const page = await openPage()

    const shifts = await suspenseLayoutShifts(page, async () => {
      await page.goto(next.url + '/steady')
    })

    expect(shifts).toEqual([])
  })

  it('leaves out a shift the app allows unless asked for it', async () => {
    const page = await openPage()

    const shifts = await suspenseLayoutShifts(page, async () => {
      await page.goto(next.url + '/allowed')
    })
    const all = await suspenseLayoutShifts(
      page,
      async () => {
        await page.reload()
      },
      { includeAllowed: true }
    )

    expect(shifts).toEqual([])
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({
      fallback: '<div#allowed-fallback>',
      allowed: true,
      allowedReason: 'empty for most accounts',
    })
    expect(all[0].message).toContain(
      'Allowed by data-nextjs-allow-layout-shift: empty for most accounts.'
    )
  })

  it('collects each scope on a page separately', async () => {
    const page = await openPage()

    const first = await suspenseLayoutShifts(page, async () => {
      await page.goto(next.url + '/shift')
    })
    const second = await suspenseLayoutShifts(page, async () => {
      await page.goto(next.url + '/steady')
    })
    const third = await suspenseLayoutShifts(page, async () => {
      await page.reload()
      await page.goto(next.url + '/shift')
    })

    expect(first).toHaveLength(1)
    expect(second).toEqual([])
    expect(third).toHaveLength(1)
  })

  it('rejects a second scope on a page while one is running', async () => {
    const page = await openPage()

    await suspenseLayoutShifts(page, async () => {
      await expect(suspenseLayoutShifts(page, async () => {})).rejects.toThrow(
        'already active'
      )
    })
  })
})
