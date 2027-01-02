import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

describe('next experimental-check browser', () => {
  const { next } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
    env: { __NEXT_PARTIAL_PREFETCHING: 'false' },
  })

  beforeAll(async () => {
    await next.fetch('/')
    await retry(async () => {
      expect(await next.hasFile('.next/dev/lock')).toBe(true)
    })
  })

  it('reports what only a browser shows', async () => {
    const result = await next.runCommand(
      [
        'experimental-check',
        'browser',
        '/client-error',
        '/hydration',
        '/console-warning',
        '/streaming',
        '/throws',
        '--json',
      ],
      {
        // The test app has no Playwright of its own.
        env: { CHROME_PATH: require('playwright').chromium.executablePath() },
      }
    )
    const routes: { route: string; errors: any[]; warnings?: string[] }[] =
      JSON.parse(result.cliOutput).routes
    const route = (name: string) => routes.find((r) => r.route === name)!
    // What the browser returned is counted.
    expect(JSON.parse(result.cliOutput).browserFindings).toBeGreaterThan(0)

    expect(result.code).toBe(1)
    expect(route('/client-error').errors).toEqual([
      expect.objectContaining({
        name: 'Error',
        message: 'Thrown in the browser',
        stack: expect.any(String),
      }),
    ])
    expect(route('/hydration').errors).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('Hydration failed'),
      }),
    ])
    expect(route('/console-warning')).toMatchObject({
      errors: [],
      warnings: [expect.stringContaining('Warned in the browser')],
    })
    expect(route('/streaming')).toMatchObject({ errors: [], warnings: [] })
    // The server says why it fails: it is not opened in the browser as well.
    expect(route('/throws')).not.toHaveProperty('browser')
    expect(route('/throws').errors).toEqual([
      expect.objectContaining({
        name: 'Error',
        message: 'Thrown while rendering',
        stack: expect.any(String),
      }),
    ])
  }, 240_000)

  it('opens a page behind a sign-in with the cookies it is given', async () => {
    const result = await next.runCommand(
      [
        'experimental-check',
        'browser',
        '/account',
        '--cookie',
        'session=s3cr3t; team=x',
        '--json',
      ],
      {
        env: { CHROME_PATH: require('playwright').chromium.executablePath() },
      }
    )
    expect(JSON.parse(result.cliOutput).routes).toEqual([
      expect.objectContaining({
        route: '/account',
        errors: [],
        warnings: [expect.stringContaining('Signed in, in the browser')],
      }),
    ])
    expect(result.cliOutput).not.toContain('s3cr3t')
  }, 240_000)

  it('keeps httpOnly of the cookies in a file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'next-check-'))
    const jar = path.join(dir, 'cookies.txt')
    await writeFile(
      jar,
      '#HttpOnly_localhost\tFALSE\t/\tFALSE\t0\tsession\ts3cr3t\nlocalhost\tFALSE\t/\tFALSE\t0\tteam\tx\n'
    )
    try {
      const result = await next.runCommand(
        [
          'experimental-check',
          'browser',
          '/account?readable',
          '--cookie',
          jar,
          '--json',
        ],
        {
          env: { CHROME_PATH: require('playwright').chromium.executablePath() },
        }
      )
      expect(JSON.parse(result.stdout).routes[0].warnings).toEqual([
        'Readable: team=x',
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 240_000)

  it('warns when nothing of a page shows until its data arrives', async () => {
    const result = await next.runCommand(
      [
        'experimental-check',
        '/',
        '/blank',
        '/streaming',
        '/blocking',
        '/blocking-allowed',
        '--width',
        '390',
      ],
      {
        env: { CHROME_PATH: require('playwright').chromium.executablePath() },
      }
    )
    expect(result.cliOutput).toMatch(/^\/ {2}200 {2}○ Static {2}OK$/m)
    expect(result.cliOutput).toMatch(
      /^\/blank {2}200 {2}◐ Partial Prerender\n {2}WARNING +layout +Nothing of the page shows until its data arrives\./m
    )
    expect(result.cliOutput).toContain('give it a fallback')
    // Not for a page with a fallback, one that validation already reports,
    // or one that allows blocking with `instant = false`.
    expect(result.cliOutput).toContain('Warnings: layout on /blank, config.')
    expect(result.cliOutput).toMatch(
      /^\/blocking-allowed {2}200 {2}ƒ Dynamic {2}OK$/m
    )
    expect(result.cliOutput).toContain('Still to do:')
    expect(result.cliOutput).toContain(
      'After fixing, run: next experimental-check /blank /blocking'
    )
  }, 240_000)

  it('checks a page in the browser that replaces its URL when it loads', async () => {
    const result = await next.runCommand(
      ['experimental-check', 'browser', '/console-warning?replace', '--json'],
      { env: { CHROME_PATH: require('playwright').chromium.executablePath() } }
    )
    const output = JSON.parse(result.cliOutput)

    expect(result.code).toBe(0)
    // Not "did not load in the browser": the page is still this check's.
    expect(output.routes[0].errors).toEqual([])
    expect(output.routes[0].warnings).toEqual([
      expect.stringContaining('Warned in the browser'),
    ])
    // It did not wait for the browser's time limit either.
    expect(output.browserMs).toBeLessThan(15_000)
  })

  it('does not count a browser that cannot start as an error in the app', async () => {
    const result = await next.runCommand(
      ['experimental-check', 'browser', '/streaming', '--json'],
      // Not a browser: it exits at once on Chromium's arguments.
      { env: { CHROME_PATH: process.execPath } }
    )
    const output = JSON.parse(result.cliOutput)

    expect(result.code).toBe(0)
    expect(output.ok).toBe(true)
    expect(output.browser).toBe('failed')
    expect(output.browserError).toEqual(expect.any(String))
    expect(output.routes[0].errors).toEqual([])
  })

  it('uses the newest browser of Playwright, and its headless shell when it has one', async () => {
    // The stand-ins are shell scripts.
    if (process.platform === 'win32') return
    const browsers = await mkdtemp(path.join(tmpdir(), 'next-check-'))
    const install = async (folder: string, name: string) => {
      await mkdir(path.join(browsers, folder, 'files'), { recursive: true })
      await writeFile(
        path.join(browsers, folder, 'files', name),
        `#!/bin/sh\necho "started ${folder}" >&2\nexit 1\n`,
        { mode: 0o755 }
      )
    }
    const started = async () => {
      const result = await next.runCommand(
        ['experimental-check', 'browser', '/streaming', '--json'],
        { env: { CHROME_PATH: '', PLAYWRIGHT_BROWSERS_PATH: browsers } }
      )
      return JSON.parse(result.cliOutput).browserError
    }
    try {
      await install('chromium-20', 'chrome')
      await install('chromium_headless_shell-20', 'chrome-headless-shell')
      expect(await started()).toBe('started chromium_headless_shell-20')
      await install('chromium-30', 'chrome')
      expect(await started()).toBe('started chromium-30')
    } finally {
      await rm(browsers, { recursive: true, force: true })
    }
  })

  it('fails a path that no route serves when the browser loads it too', async () => {
    const result = await next.runCommand(
      ['experimental-check', 'browser', '/does-not-exist'],
      { env: { CHROME_PATH: require('playwright').chromium.executablePath() } }
    )
    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain('The app has no page at this path.')
  })

  it('keeps warnings separate for two queries on the same page', async () => {
    const result = await next.runCommand(
      [
        'experimental-check',
        'browser',
        '/console-warning?label=first',
        '/console-warning?label=second',
        '--json',
      ],
      { env: { CHROME_PATH: require('playwright').chromium.executablePath() } }
    )
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).routes).toMatchObject([
      { warnings: [expect.stringContaining('first')] },
      { warnings: [expect.stringContaining('second')] },
    ])
  })

  it('loads several routes in the browser at the same time', async () => {
    const result = await next.runCommand(
      [
        'experimental-check',
        'browser',
        '/client-error',
        '/hydration',
        '/streaming',
        '--json',
      ],
      {
        // The test app has no Playwright of its own.
        env: { CHROME_PATH: require('playwright').chromium.executablePath() },
      }
    )
    const output = JSON.parse(result.cliOutput)
    const route = (name: string) =>
      output.routes.find((r: { route: string }) => r.route === name)
    // Each finding belongs to the page it came from.
    expect(route('/client-error').errors).toEqual([
      expect.objectContaining({ message: 'Thrown in the browser' }),
    ])
    expect(route('/hydration').errors).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('Hydration failed'),
      }),
    ])
    expect(route('/streaming')).toMatchObject({ errors: [], warnings: [] })
    expect(output.browserMs).toBeGreaterThan(0)
  }, 240_000)

  it('does not report a browser check when no path answered with a page', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'browser',
      '/moved',
      '--json',
    ])

    // No page was seen, so nothing passed.
    expect(result.code).toBe(1)
    const json = JSON.parse(result.stdout)
    expect(json.browser).toBe('no page')
    expect(json.browserMs).toBeUndefined()
  })

  it('opens a page with the fragment it was given', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'browser',
      '/console-warning?hash#reviews',
      '--json',
    ])

    expect(JSON.parse(result.stdout).routes[0].warnings).toEqual([
      'Opened with #reviews',
    ])
  })

  it('opens a page without a fragment when none was given', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'browser',
      '/console-warning?hash',
      '--json',
    ])

    // The check's own marker is not something the page reads.
    expect(JSON.parse(result.stdout).routes[0].warnings).toEqual([
      'Opened with ',
    ])
  })
})
