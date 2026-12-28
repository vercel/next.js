import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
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
      link: true,
      changed: true,
      shell: 'Home Tag b\nList\nTag a\nLoading list',
      screenshot: '.next/dev/next-check/list-tag-b.png',
      notPrefetched: ['searchParams'],
      waiting: [
        {
          content: 'b one b two b three',
          fallback: 'Loading list',
          ms: expect.any(Number),
          on: expect.arrayContaining([
            {
              name: 'getNotes',
              ms: expect.any(Number),
              source: expect.stringMatching(/^app\/data\.ts:\d+$/),
              caller: expect.stringMatching(/^app\/list\/page\.tsx:\d+$/),
            },
          ]),
        },
      ],
    })
    expect(await next.hasFile(list.instant.screenshot)).toBe(true)
    // The other page that is checked links to it.
    expect(home.instant).toMatchObject({
      from: '/list?tag=b',
      link: true,
      waiting: [],
    })
  }, 240_000)

  it('says when a click changes nothing until the data is there', async () => {
    const result = await check('/list?tag=a', '--from', '/list?tag=b')

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain(
      'After a click on /list?tag=b, the screen does not change until the data is there.'
    )
    expect(result.cliOutput).toMatch(/waits [\d.]+ m?s(, mostly)? for getNotes/)
    expect(result.cliOutput).toContain('give it a key')
  }, 240_000)

  it('clicks a link back to a page, and says why cached data comes later', async () => {
    // Nothing on `/` links to it, so the click is on a page it links to.
    const result = await check('/shelf')

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain(
      'After a click on /shelf/first, a part of the page is on screen at once. 1 part comes later.'
    )
    expect(result.cliOutput).toMatch(
      /Comes later: "First book Second book", in place of "Loading books"\. It waits [\d.]+ m?s(, mostly)? for searchParams \(app\/shelf\/page\.tsx:\d+\)/
    )
    expect(result.cliOutput).toContain(
      'The prefetch leaves out everything that comes after `await searchParams`, cached data too.'
    )
    expect(result.cliOutput).toContain('instant() from @next/playwright')
  }, 240_000)

  it('clicks the link back too, which can show less than the way there', async () => {
    const result = await check('/shelf/first', '--from', '/shelf')

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain(
      'After a click on /shelf, the whole page is on screen at once.'
    )
    expect(result.cliOutput).toMatch(
      /After a click back to \/shelf, a part of the page is on screen at once\. 1 part comes later\.[\s\S]*Comes later: "First book Second book"/
    )

    // Both ways are asked for here, so neither is shown twice.
    const both = await check('/shelf/first', '/shelf', '--json')
    const [first, shelf] = JSON.parse(both.cliOutput).routes
    expect(first.instant).toMatchObject({ from: '/shelf', link: true })
    expect(first.instant.back).toBeUndefined()
    expect(shelf.instant).toMatchObject({ from: '/shelf/first', link: true })

    // What to do about it is said once for the whole run.
    const { cliOutput } = await check('/shelf', '/list?tag=b')
    expect(cliOutput.match(/part comes later/g)).toHaveLength(2)
    expect(cliOutput.match(/instant\(\) from @next\/playwright/g)).toHaveLength(
      1
    )
  }, 240_000)

  it('says when nothing of the page is on screen until its data is there', async () => {
    const result = await check('/blocks', '/waits', '--json')
    const [blocks, waits] = JSON.parse(result.cliOutput).routes

    expect(result.code).toBe(1)
    expect(blocks.instant.blocking).toBe('blocks')
    // It exports `instant = false`.
    expect(waits.instant.blocking).toBe('opted out')
  }, 240_000)

  it('takes instant = false of a layout for opening it, not for its tabs', async () => {
    const between = await check('/tabs/b', '--from', '/tabs/a', '--json')
    const into = await check('/tabs/b', '--from', '/', '--json')
    const instantOf = (result: { stdout: string }) =>
      JSON.parse(result.stdout).routes[0].instant

    expect(instantOf(between)).toMatchObject({
      from: '/tabs/a',
      link: true,
      blocking: 'blocks',
    })
    expect(between.code).toBe(1)
    expect(instantOf(into)).toMatchObject({ from: '/', blocking: 'opted out' })
  }, 240_000)

  it('runs only when it is named, and the check of everything says how', async () => {
    const result = await next.runCommand(['check', '/waits'], {
      timeout: 240_000,
    })

    expect(result.cliOutput).not.toMatch(/^ {2}\w+ +instant/m)
    expect(result.cliOutput).toContain('Run: next check instant /waits')

    const from = await next.runCommand(['check', '/waits', '--from', '/'])
    expect(from.code).toBe(2)
    expect(from.cliOutput).toContain('next check instant /waits --from /')
  }, 240_000)

  it('passes a page that is meant to wait for its data', async () => {
    const result = await check('/waits')

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain(
      'exports `instant = false`, so this may be intended'
    )
  }, 240_000)

  it('does not say that something comes later when the fallback already shows it', async () => {
    const result = await check('/same')

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain('the whole page is on screen at once')
    expect(result.cliOutput).not.toContain('Comes later')
  }, 240_000)

  it('says when the browser fills in the rest of the page', async () => {
    const result = await check('/client')

    expect(result.cliOutput).toContain('| Loading orders')
    expect(result.cliOutput).toContain(
      'Comes later: "Three orders", from code that runs in the browser'
    )
    expect(result.cliOutput).not.toContain(
      'the whole page is on screen at once'
    )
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

  it('only opens pages of the dev server', async () => {
    let requests = 0
    const other = createServer((_, response) => {
      requests++
      response.end()
    })
    await new Promise<void>((resolve) =>
      other.listen(0, '127.0.0.1', () => resolve())
    )
    try {
      const to = `http://127.0.0.1:${(other.address() as AddressInfo).port}/`
      const result = await check(
        `/leaves?to=${encodeURIComponent(to)}`,
        '--json'
      )
      const [leaves] = JSON.parse(result.cliOutput).routes

      expect(leaves.status).toBe(200)
      expect(requests).toBe(0)
    } finally {
      other.close()
    }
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
