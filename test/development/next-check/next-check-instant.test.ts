import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'

describe('next check instant', () => {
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
    next.runCommand(['check', 'instant', ...args], {
      env: { CHROME_PATH: require('playwright').chromium.executablePath() },
    })

  it('shows the shell of a navigation and what the rest waits for', async () => {
    const result = await check('/list?tag=b', '/', '--json')
    const [list, home] = JSON.parse(result.cliOutput).routes

    expect(result.code).toBe(0)
    expect(list.instant).toEqual({
      from: '/',
      changed: true,
      shell: 'Home Tag b\nList\nTag a\nLoading list',
      screenshot: '.next/dev/next-check/list-tag-b.png',
      waiting: [
        {
          fallback: 'Loading list',
          ms: expect.any(Number),
          on: expect.arrayContaining([
            {
              name: 'getNotes',
              ms: expect.any(Number),
              source: expect.stringMatching(/^app\/data\.ts:\d+$/),
            },
          ]),
        },
      ],
    })
    expect(await next.hasFile(list.instant.screenshot)).toBe(true)
    // There is no other page to come from: it is loaded.
    expect(home.instant).toMatchObject({ from: null, waiting: [] })
  }, 240_000)

  it('says when a click changes nothing until the data is there', async () => {
    const result = await check('/list?tag=a', '--from', '/list?tag=b')

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain(
      'nothing changes on screen at a click on /list?tag=b until the data is there'
    )
    expect(result.cliOutput).toMatch(/waits [\d.]+ m?s, (mostly )?for getNotes/)
    expect(result.cliOutput).toContain('give it a key')
  }, 240_000)

  it('says when the browser fills in the rest of the page', async () => {
    const result = await check('/client')

    expect(result.cliOutput).toContain('| Loading orders')
    expect(result.cliOutput).toContain(
      'Comes later, from code that runs in the browser: "Three orders"'
    )
    expect(result.cliOutput).not.toContain('the whole page is there')
  }, 240_000)

  it('loads the page when the one to come from redirects to it', async () => {
    const result = await check('/steady', '--from', '/moved', '--json')
    const [steady] = JSON.parse(result.cliOutput).routes

    expect(steady.instant).toMatchObject({ from: null, changed: true })
  }, 240_000)

  it('loads the page when the one to come from leaves for another origin', async () => {
    const result = await check('/steady', '--from', '/away', '--json')
    const [steady] = JSON.parse(result.cliOutput).routes

    expect(steady.instant).toMatchObject({ from: null, changed: true })
  }, 240_000)

  it('shows a page behind a sign-in with the cookies it is given', async () => {
    const result = await check('/account', '--cookie', 'session=ada', '--json')
    const [account] = JSON.parse(result.cliOutput).routes

    expect(account).toMatchObject({ route: '/account', status: 200 })
    expect(account.instant).toMatchObject({
      from: '/',
      changed: true,
      // What only reads the session is part of the App Shell a link prefetches.
      shell: expect.stringContaining('Signed in as ada'),
    })
  }, 240_000)
})
