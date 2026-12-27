import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'

describe('next check layout', () => {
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
    next.runCommand(['check', 'layout', ...args], {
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
        elements: ['<button#save> "Save" in Page', '<p> "Below" in Page'],
        down: 40,
        right: 0,
        cause: {
          element: expect.stringMatching(/^<ul#notes> .* in Notes$/),
          from: 20,
          to: 60,
        },
      }))
    )
    // The space that is kept is right for a wide window only.
    expect(layout('/phone')).toEqual([
      expect.objectContaining({ width: 390, down: 40 }),
    ])
    expect(layout('/steady')).toEqual([])
  }, 240_000)

  it('does not take a scrollbar for movement on a phone', async () => {
    const result = await check('/tall', '--width', '390', '--json')
    const [tall] = JSON.parse(result.cliOutput).routes

    expect(tall.layout).toEqual([])
  }, 240_000)

  it('loads the page at the widths it is given', async () => {
    const result = await check('/phone', '--width', '700', '--width', '1000')
    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain(
      'At 700 px wide, <button#save> "Save" in Page moved 20 px down'
    )
    expect(result.cliOutput).not.toContain('1000 px wide,')

    const wrong = await check('/phone', '--width', 'wide')
    expect(wrong.code).toBe(2)
    expect(wrong.cliOutput).toContain('Pass a width from 200 to 4000.')
  }, 240_000)

  it('loads a page behind a sign-in with the cookies it is given', async () => {
    const result = await check('/account', '--cookie', 'session=ada', '--json')
    const [account] = JSON.parse(result.cliOutput).routes

    expect(account).toMatchObject({ route: '/account', status: 200 })
    expect(account.layout).toEqual(
      [390, 1280].map((width) => expect.objectContaining({ width, down: 40 }))
    )
  }, 240_000)
})
