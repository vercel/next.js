import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'

describe('next experimental-check layout', () => {
  const { next } = nextTestSetup({
    files: path.join(__dirname, 'fixture-pages'),
  })

  beforeAll(async () => {
    await next.fetch('/')
    await retry(async () => {
      expect(await next.hasFile('.next/dev/lock')).toBe(true)
    })
  })

  const check = (...args: string[]) =>
    next.runCommand(['experimental-check', 'layout', ...args], {
      env: { CHROME_PATH: require('playwright').chromium.executablePath() },
    })

  it('says what moves while a page loads, and what moved it', async () => {
    const result = await check('/moves', '/phone', '/steady', '--json')
    const routes: { route: string; layout: any[] }[] = JSON.parse(
      result.cliOutput
    ).routes
    const layout = (name: string) =>
      routes.find((r) => r.route === name)!.layout

    // Something to look at, not an error.
    expect(result.code).toBe(0)
    expect(layout('/moves')).toEqual(
      [390, 1280].map((width) => ({
        width,
        // The boundary, with what it showed first and what came in its place.
        causes: [
          {
            element: '<Suspense> in Page',
            source: expect.stringMatching(/^app[\\/]moves[\\/]page\.tsx:21$/),
            fallback: '<p> "Loading notes"',
            content: expect.stringMatching(/^<ul#notes> /),
            side: 'height',
            from: 20,
            to: 60,
          },
        ],
        elements: [
          { element: '<button#save> "Save" in Page', down: 40, right: 0 },
          { element: '<p> "Below" in Page', down: 40, right: 0 },
        ],
      }))
    )
    // The space that is kept is right for a wide window only.
    expect(layout('/phone')).toEqual([
      expect.objectContaining({
        width: 390,
        elements: [expect.objectContaining({ down: 40 })],
      }),
    ])
    expect(layout('/steady')).toEqual([])
  }, 240_000)

  it('waits for slow data, and follows what is pushed out of the window', async () => {
    const result = await check('/slow', '/pushed', '--width', '390', '--json')
    const { routes } = JSON.parse(result.cliOutput)
    const button = (down: number) => [
      expect.objectContaining({
        elements: [{ element: '<button#save> "Save" in Page', down, right: 0 }],
      }),
    ]
    expect(routes[0].layoutUnsettled).toBeUndefined()
    expect(routes[0].layout).toEqual(button(40))
    expect(routes[1].layout).toEqual(button(2980))
  }, 240_000)

  it('loads pages that share a static shell at the same time', async () => {
    const result = await check('/story/a', '/story/b', '--json')
    for (const { layout, layoutUnsettled } of JSON.parse(result.cliOutput)
      .routes) {
      expect(layoutUnsettled).toBeUndefined()
      expect(layout.map(({ width }: { width: number }) => width)).toEqual([
        390, 1280,
      ])
    }
  }, 240_000)

  it('says that what a page shows with cookies was not checked', async () => {
    const without = await check('/profile', '/steady', '--width', '390')
    expect(without.cliOutput).toContain(
      '/profile reads cookies and was checked without any. To check what a signed-in user, or one with items in a cart, sees'
    )
    expect(without.cliOutput).toMatch(/^\/steady {2}200 {2}OK$/m)

    const given = await check('/profile', '--width', '390', '--cookie', 'a=b')
    expect(given.cliOutput).toMatch(/^\/profile {2}200 {2}OK$/m)
    expect(given.cliOutput).not.toContain('checked without any')
  }, 240_000)

  it('leaves out what moves on another origin', async () => {
    const result = await check('/leaves', '--width', '390', '--json')
    const [leaves] = JSON.parse(result.cliOutput).routes

    expect(leaves.layout ?? []).toEqual([])
  }, 240_000)

  it('does not take a scrollbar for movement on a phone', async () => {
    const result = await check('/tall', '--width', '390', '--json')
    const [tall] = JSON.parse(result.cliOutput).routes

    expect(tall.layout).toEqual([])
  }, 240_000)

  it('finds what moves content sideways, and what the browser changes itself', async () => {
    const result = await check('/sideways', '/grows', '--width', '390')

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain(
      'is 30 px wide, the content <span#badge> "3 notes" is 90 px wide. Moves <button#menu> "Menu" in Page 60 px right.'
    )
    // No boundary to name: the element that grew, where it is written.
    expect(result.cliOutput).toMatch(
      /<div#banner> "Back online" in Banner \(app[\\/]grows[\\/]page\.tsx:\d+\)\n +At 390 px wide: it went from 10 to 50 px high\. Moves <h1> "Status" in Page 40 px down\./
    )
    expect(result.cliOutput).toContain(
      'Warnings: layout on /sideways, layout on /grows.'
    )
  }, 240_000)

  it('names what moved everything, not what arrived with it', async () => {
    const result = await check('/together', '--width', '390', '--json')
    const [together] = JSON.parse(result.cliOutput).routes

    // The list beside the heading grew at the same time, and moved itself.
    expect(together.layout).toEqual([
      expect.objectContaining({
        causes: [
          expect.objectContaining({
            element: expect.stringContaining('<div#banner>'),
          }),
        ],
        elements: expect.arrayContaining([
          expect.objectContaining({
            element: expect.stringContaining('<h1>'),
            down: 40,
          }),
          expect.objectContaining({
            element: expect.stringContaining('<section#list>'),
            down: 40,
          }),
        ]),
      }),
    ])
  }, 240_000)

  it('loads a page of which nothing is prerendered', async () => {
    const result = await check('/unprerendered', '--width', '390', '--json')
    const { routes, otherErrors } = JSON.parse(result.cliOutput)

    expect(routes[0].layout).toEqual([
      expect.objectContaining({
        elements: [expect.objectContaining({ down: 40 })],
      }),
    ])
    // Holding the load is what fails there, and the page does not.
    expect(routes[0].errors).toEqual([])
    expect(otherErrors).toEqual([])
  }, 240_000)

  it('does not say that nothing moves when an error takes the place of the page', async () => {
    const result = await check('/fails', '--width', '390')

    expect(result.cliOutput).toMatch(
      /INFO +layout +Not checked: the page shows an error instead of its content\./
    )
    expect(result.cliOutput).not.toMatch(/200 {2}OK/)
  }, 240_000)

  it('reports what moves and comes back', async () => {
    const result = await check('/returns', '--width', '390')

    expect(result.cliOutput).toMatch(
      /<h1> "Status" in Page 40 px down and back/
    )
  }, 240_000)

  it('does not say that nothing moves on a page that never stops changing', async () => {
    const result = await check('/clock', '--width', '390')

    expect(result.cliOutput).toMatch(
      /INFO +layout +Nothing moved while this check looked\. At 390 px wide the page had not finished loading/
    )
  }, 240_000)

  it('loads the page at the widths it is given', async () => {
    const result = await check('/phone', '--width', '700', '--width', '1000')
    expect(result.code).toBe(0)
    expect(result.cliOutput).toMatch(
      /WARNING +layout .*\n +<Suspense> in Page \(app[\\/]phone[\\/]page\.tsx:\d+\)\n +At 700 px wide: the fallback <div> "Loading notes" is \d+ px high, the content <div#notes> .* is \d+ px high\. Moves <button#save> "Save" in Page 20 px down/
    )
    expect(result.cliOutput).toContain('Give the fallback the size')
    expect(result.cliOutput).not.toContain('1000 px')

    const wrong = await check('/phone', '--width', 'wide')
    expect(wrong.code).toBe(2)
    expect(wrong.cliOutput).toContain('Pass a width from 200 to 4000.')
  }, 240_000)

  it('says that production shows the movement too', async () => {
    const result = await check('/moves', '/posts/other', '/posts/built')

    expect(result.cliOutput).toMatch(
      /layout +Content moves while the page loads\./
    )
    expect(result.cliOutput).toContain(
      'Layout shifts can happen in production too.'
    )
    expect(result.cliOutput).toContain(
      'Layout shifts on pages with params can happen in production too, at least on the first visit to a URL that was not built ahead.'
    )
    // Said once for both pages.
    expect(result.cliOutput.match(/Give the fallback the size/g)).toHaveLength(
      1
    )
    expect(result.cliOutput).toContain(
      'After fixing, run: next experimental-check layout /moves /posts/other'
    )
    // A page that was built ahead has its content from the start.
    expect(result.cliOutput).toMatch(/^\/posts\/built {2}200 {2}OK$/m)
  }, 240_000)

  it('prints the same movement on several pages once', async () => {
    const result = await check('/moves?a', '/moves?b', '--width', '390')
    expect(result.cliOutput).toContain(
      'Content moves while these pages load: /moves?a, /moves?b.'
    )
    expect(result.cliOutput.match(/<Suspense> in Page/g)).toHaveLength(1)
    expect(result.cliOutput).toContain(
      'Warnings: layout on /moves?a, layout on /moves?b.'
    )
  }, 240_000)

  it('finds what a fallback and its content show in different places', async () => {
    const result = await check('/swapped', '--width', '390', '--json')
    const [swapped] = JSON.parse(result.stdout).routes
    expect(result.code).toBe(0)
    // The browser reports no shift for replaced nodes. Numbers are left out.
    expect(swapped.layout).toEqual([
      {
        width: 390,
        causes: [
          expect.objectContaining({
            element: '<Suspense> in Page',
            from: 200,
            to: 200,
          }),
        ],
        elements: [
          {
            element: expect.stringContaining('Your account'),
            down: 40,
            right: 0,
          },
          {
            element: expect.stringContaining('Basket (2)'),
            down: 40,
            right: 12,
          },
        ],
      },
    ])
  }, 240_000)

  it('goes on when the browser fails on one page', async () => {
    const result = await check('/breaks', '/steady', '--width', '390')
    expect(result.code).toBe(0)
    expect(result.cliOutput).toMatch(
      /INFO +layout +Not checked: the browser failed on this page \(Error: broken by the page\)\./
    )
    expect(result.cliOutput).toMatch(/^\/steady {2}200 {2}OK$/m)
  }, 240_000)

  it('loads a page behind a sign-in with the cookies it is given', async () => {
    const result = await check('/account', '--cookie', 'session=ada', '--json')
    const [account] = JSON.parse(result.cliOutput).routes

    expect(account).toMatchObject({ route: '/account', status: 200 })
    expect(account.layout).toEqual(
      [390, 1280].map((width) =>
        expect.objectContaining({
          width,
          elements: expect.arrayContaining([
            expect.objectContaining({ down: 40 }),
          ]),
        })
      )
    )
  }, 240_000)
})
