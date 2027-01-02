import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import path from 'path'

describe('next experimental-check instant', () => {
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
    next.runCommand(['experimental-check', 'instant', ...args], {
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
      '/list?tag=b → /list?tag=a: the screen does not change until the data is there.'
    )
    expect(result.cliOutput).toMatch(/Waits [\d.]+ m?s(, mostly)? for getNotes/)
    expect(result.cliOutput).toContain('give the <Suspense> boundary a key')
  }, 240_000)

  it('does not count what was waited for before the click', async () => {
    const waits = async (...args: string[]) => {
      const result = await check(...args, '--json')
      return JSON.parse(result.stdout).routes[0].instant.waiting
    }
    // The same page with other search params, and a page left hidden.
    for (const waiting of [
      await waits('/earlier?tag=b', '--from', '/earlier'),
      await waits('/blocks', '--from', '/earlier'),
    ]) {
      expect(waiting).toHaveLength(1)
      const names = waiting[0].on.map(({ name }: { name: string }) => name)
      expect(names).toContain('getNotes')
      expect(names).not.toContain('getEarlier')
    }
  }, 240_000)

  it('clicks a link back to a page, and says why cached data comes later', async () => {
    // Nothing on `/` links to it, so the click is on a page it links to.
    const result = await check('/shelf')

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain(
      '/shelf/first → /shelf: part of the page is on screen at the click, 1 part later.'
    )
    expect(result.cliOutput).toMatch(
      /Later: "First book Second book" replaces "Loading books"\. Waits [\d.]+ m?s(, mostly)? for searchParams \(app\/shelf\/page\.tsx:\d+\)/
    )
    expect(result.cliOutput).toContain(
      'To show what depends on searchParams at the click, set prefetch={true} on the link: '
    )
    expect(result.cliOutput).toContain('/docs/app/guides/instant-navigation')

    // And that is what it does.
    const ahead = await check('/shelf', '--from', '/ahead')
    expect(ahead.cliOutput).toContain(
      '/ahead → /shelf: the whole page is on screen at the click.'
    )
  }, 240_000)

  it('does not judge a page that the click did not lead to', async () => {
    const { cliOutput } = await check('/steady', '--from', '/stays')
    expect(cliOutput).toContain(
      '/stays → /steady: not checked, the browser ended on /stays.'
    )
  }, 240_000)

  it('takes another number for new content, and a clock for a clock', async () => {
    const result = await check('/total', '/clock', '--json')
    const [total, clock] = JSON.parse(result.cliOutput).routes

    expect(total.instant.later).toEqual([
      expect.stringMatching(/Total: 25 euros/),
    ])
    expect(clock.instant.later).toBeUndefined()
    expect(clock.instant.settled).toBe(false)
  }, 240_000)

  it('says what to do about it once for the whole run', async () => {
    const { cliOutput } = await check('/shelf', '/list?tag=b')
    expect(cliOutput.match(/1 part later/g)).toHaveLength(2)
    expect(cliOutput.match(/Guide, with how/g)).toHaveLength(1)
  }, 240_000)

  it('says when nothing of the page is on screen until its data is there', async () => {
    const result = await check('/blocks', '/waits', '--json')
    const [blocks, waits] = JSON.parse(result.cliOutput).routes

    expect(result.code).toBe(1)
    expect(blocks.instant.blocking).toBe('blocks')
    // It exports `instant = false`.
    expect(waits.instant.blocking).toBe('opted out')
  }, 240_000)

  it('loads a page of which nothing is prerendered', async () => {
    const page = '/unprerendered'
    const result = await check(page, '--from', page, '--json')
    const { routes, otherErrors } = JSON.parse(result.cliOutput)

    expect(routes[0].instant).toMatchObject({
      from: null,
      shell: '',
      blocking: 'opted out',
    })
    expect(routes[0].instant).not.toHaveProperty('screenshot')
    // Holding the load is what fails there, and the page does not.
    expect(routes[0].errors).toEqual([])
    expect(otherErrors).toEqual([])
    expect(result.code).toBe(0)
  }, 240_000)

  it('does not judge an error that takes the place of the page', async () => {
    const { cliOutput } = await check('/fails', '--from', '/')
    expect(cliOutput).toContain(
      '/fails (no link found): not checked, the page shows an error instead of its content.'
    )
    expect(cliOutput).not.toContain('Screenshot')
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
    const result = await next.runCommand(['experimental-check', '/waits'])

    expect(result.cliOutput).not.toMatch(/^ {2}\w+ +instant/m)
    expect(result.cliOutput).toContain(
      'To see what a click on a link shows: next experimental-check instant /waits'
    )

    const from = await next.runCommand([
      'experimental-check',
      '/waits',
      '--from',
      '/',
    ])
    expect(from.code).toBe(2)
    expect(from.cliOutput).toContain(
      'next experimental-check instant /waits --from /'
    )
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
    expect(result.cliOutput).toContain('the whole page is on screen at')
    expect(result.cliOutput).not.toContain('Later:')
  }, 240_000)

  it('says when the browser fills in the rest of the page', async () => {
    const result = await check('/client')

    expect(result.cliOutput).toContain('| Loading orders')
    expect(result.cliOutput).toContain(
      'Later: "Three orders", from code that runs in the browser'
    )
    expect(result.cliOutput).not.toContain('the whole page is on screen')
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
