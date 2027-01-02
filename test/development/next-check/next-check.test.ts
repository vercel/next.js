import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

const partialPrefetchingWarning =
  'Set `partialPrefetching` to either `true` or `false`.'

describe('next experimental-check', () => {
  const { next } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
    // The fixture omits partialPrefetching to exercise its config warning.
    env: { __NEXT_PARTIAL_PREFETCHING: 'false' },
  })

  beforeAll(async () => {
    // The dev server writes its lockfile, which next experimental-check finds it by, once
    // it has handled a request.
    await next.fetch('/')
    await retry(async () => {
      expect(await next.hasFile('.next/dev/lock')).toBe(true)
    })
  })

  it('starts a temporary server and releases it before the next check', async () => {
    await next.stop()
    try {
      // The last one is rewritten by the proxy, as on a plain `next dev`.
      for (const route of ['/streaming', '/blog/hello', '/once?once=1']) {
        const result = await next.runCommand([
          'experimental-check',
          'errors',
          route,
          '--json',
        ])
        expect(JSON.parse(result.stdout)).toMatchObject({
          ok: true,
          devServer: 'started',
          routes: [{ route, status: 200, errors: [], validation: 'passed' }],
        })
        expect(result.code).toBe(0)
      }
    } finally {
      await next.start()
    }
  })

  it('says what the server logged when a page failed before it ran', async () => {
    await next.stop()
    try {
      const result = await next.runCommand([
        'experimental-check',
        'errors',
        '/streaming?proxy-throws=1',
      ])
      expect(result.cliOutput).toMatch(
        /The page failed before it ran\. The server's log has this from the same time: Error: the proxy could not read its settings \(.*next-development\.log\)/
      )
      expect(result.code).toBe(1)
    } finally {
      await next.start()
    }
  })

  it('reports the errors of each path given and exits with an error', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/',
      '/streaming',
      '/blocking',
      '/throws',
      '/blog/[slug]',
      '/users/[id]',
    ])

    expect(result.code).toBe(1)
    expect(result.cliOutput).toMatch(/^\/ {2}200 {2}OK$/m)
    expect(result.cliOutput).toMatch(/^\/streaming {2}200 {2}OK$/m)
    // A blocking route answers 200: only dev validation reports it.
    expect(result.cliOutput).toMatch(/^\/blocking {2}200\n {2}ERROR +errors/m)
    expect(result.cliOutput).toContain(
      'Next.js encountered uncached data during prerendering'
    )
    expect(result.cliOutput).toMatch(/app[\\/]blocking[\\/]page\.tsx:\d+:\d+/)
    expect(result.cliOutput).toContain('Cache Components validation failed.')
    expect(result.cliOutput).toMatch(/^\/throws {2}500\n {2}ERROR +errors/m)
    // A Route Handler is not a page: it is not requested.
    expect(result.cliOutput).not.toContain('/feed')
    expect(result.cliOutput).toContain('Thrown while rendering')
    // A dynamic route is requested with a path from generateStaticParams.
    expect(result.cliOutput).toMatch(
      /^\/blog\/\[slug\] \(\/blog\/hello\) {2}200 {2}OK$/m
    )
    expect(result.cliOutput).toMatch(/^\/users\/\[id\] {2}Not checked: /m)
    expect(result.cliOutput).toMatch(
      /^Dev server: http:\/\/localhost:\d+, already running\./m
    )
    // The result ends with every error in one place.
    expect(result.cliOutput.trim()).toMatch(
      /^Checked 5 of 6 pages\. Not checked: \/users\/\[id\]\. Errors: errors on \/blocking, errors on \/throws\./m
    )
    // One command at the end checks the pages with findings again.
    expect(result.cliOutput.match(/next experimental-check .*/g)).toEqual([
      'next experimental-check errors /blocking /throws',
    ])
  })

  it('checks the routes it is given', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/streaming',
      '/throws',
      '/blog/hello',
      '--json',
    ])

    expect(result.code).toBe(1)
    expect(JSON.parse(result.cliOutput).routes).toEqual([
      {
        route: '/streaming',
        outcome: 'passed',
        status: 200,
        errors: [],
        validation: 'passed',
      },
      {
        route: '/throws',
        outcome: 'failed',
        status: 500,
        errors: [
          {
            name: 'Error',
            message: 'Thrown while rendering',
            stack: expect.stringMatching(
              /app[\\/]throws[\\/]page\.tsx:\d+:\d+/
            ),
          },
        ],
      },
      {
        route: '/blog/hello',
        outcome: 'passed',
        status: 200,
        errors: [],
        validation: 'passed',
      },
    ])
  })

  it('says that the code does not compile, without the colors of the compiler', async () => {
    const page = 'app/streaming/page.tsx'
    await next.patchFile(
      page,
      (content) => `import './not-there'\n${content}`,
      async () => {
        const result = await next.runCommand([
          'experimental-check',
          'errors',
          '/streaming',
          '--json',
        ])
        const { routes, buildErrors } = JSON.parse(result.cliOutput)

        expect(result.code).toBe(1)
        expect(routes[0].errors).toEqual([
          {
            name: 'Error',
            message: 'The page failed: the code does not compile.',
          },
        ])
        expect(buildErrors).toEqual([
          expect.stringContaining("Can't resolve './not-there'"),
        ])
        expect(buildErrors[0]).not.toContain('\u001b')
      }
    )
    await retry(async () => {
      expect((await next.fetch('/streaming')).status).toBe(200)
    })
  })

  it('checks one route and reports it as JSON', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/streaming',
      '--json',
    ])

    expect(result.code).toBe(0)
    expect(JSON.parse(result.cliOutput)).toEqual({
      ok: true,
      devServer: 'running',
      routes: [
        {
          route: '/streaming',
          outcome: 'passed',
          status: 200,
          errors: [],
          validation: 'passed',
        },
      ],
      buildErrors: [],
      configErrors: [
        expect.objectContaining({
          message: expect.stringContaining(partialPrefetchingWarning),
        }),
      ],
      otherErrors: [],
      browser: 'skipped',
      otherRequests: [],
      notChecked: [
        '/',
        '/account',
        '/blank',
        '/blocking',
        '/blocking-allowed',
        '/blog/[slug]',
        '/client-error',
        '/console-warning',
        '/hydration',
        '/sends-on',
        '/throws',
        '/users/[id]',
      ],
    })
  })

  it('keeps what next.config prints out of the JSON output', async () => {
    const result = await next.runCommand(
      ['experimental-check', 'errors', '/streaming', '--json'],
      { env: { NEXT_CHECK_NOISY_CONFIG: '1' } }
    )
    expect(JSON.parse(result.stdout).ok).toBe(true)
    expect(result.stderr).toContain('printed by the config')
    expect(result.stderr).toContain('written by the config')
  })

  it('prints config warnings without failing a healthy route', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/streaming',
    ])

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain('WARNING  config')
    expect(result.cliOutput).toContain(partialPrefetchingWarning)
  })

  it('checks a dynamic route without generateStaticParams when given a path', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/users/1',
      '--json',
    ])

    expect(result.code).toBe(0)
    expect(JSON.parse(result.cliOutput).routes).toEqual([
      {
        route: '/users/1',
        outcome: 'passed',
        status: 200,
        errors: [],
        validation: 'passed',
      },
    ])
  })

  it('fails a path that no route of the app serves', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/does-not-exist',
    ])
    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain('/does-not-exist  404')
    expect(result.cliOutput).toContain('The app has no page at this path.')
  })

  it('does not request a path that resolves to another host', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '//example.com/',
      '--json',
    ])

    expect(result.code).toBe(1)
    expect(JSON.parse(result.cliOutput).routes).toEqual([
      {
        route: '//example.com/',
        outcome: 'failed',
        status: null,
        errors: [],
      },
    ])
  })

  it('does not report an error again that an earlier check reported', async () => {
    await next.runCommand(['experimental-check', 'errors', '/throws'])
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/streaming',
      '--json',
    ])

    expect(JSON.parse(result.cliOutput).otherErrors).toEqual([])
  })

  it('reports the errors of a rewritten path under the path that was asked for', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/streaming',
      '/rewritten',
      '--json',
    ])

    expect(result.code).toBe(1)
    const output = JSON.parse(
      result.cliOutput.slice(result.cliOutput.indexOf('{'))
    )
    expect(output.otherErrors).toEqual([])
    expect(output.routes).toEqual([
      {
        route: '/streaming',
        outcome: 'passed',
        status: 200,
        errors: [],
        validation: 'passed',
      },
      {
        route: '/rewritten',
        outcome: 'failed',
        servedBy: '/throws',
        status: 500,
        errors: [
          expect.objectContaining({
            message: 'Thrown while rendering',
            stack: expect.stringMatching(
              /app[\\/]throws[\\/]page\.tsx:\d+:\d+/
            ),
          }),
        ],
      },
    ])
  })

  it('checks the route a rewritten path renders, under the path that was asked for', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/post/hello?ref=home',
    ])

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain(
      '/post/hello?ref=home (rewritten to /blog/[slug])  200'
    )
    // The route the path rendered is not listed as left out.
    expect(result.cliOutput).not.toContain('/blog/[slug],')
  })

  it('says which route a path that the proxy rewrites renders', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/by-proxy/blog/hello',
      '/by-proxy/throws',
      '/by-proxy/absent',
      '--json',
    ])

    const output = JSON.parse(
      result.cliOutput.slice(result.cliOutput.indexOf('{'))
    )
    expect(output.otherErrors).toEqual([])
    expect(output.otherRequests).toEqual([])
    expect(output.routes).toEqual([
      expect.objectContaining({
        route: '/by-proxy/blog/hello',
        outcome: 'passed',
        servedBy: '/blog/[slug]',
      }),
      expect.objectContaining({
        route: '/by-proxy/throws',
        outcome: 'failed',
        servedBy: '/throws',
        errors: [
          expect.objectContaining({ message: 'Thrown while rendering' }),
        ],
      }),
      expect.objectContaining({
        route: '/by-proxy/absent',
        outcome: 'failed',
        status: 404,
        errors: [
          expect.objectContaining({
            message: 'The app has no page at this path.',
          }),
        ],
      }),
    ])
  })

  it('checks a pattern with the path it generates now, not one it generated before', async () => {
    const page = 'app/blog/[slug]/page.tsx'
    const before = await next.runCommand([
      'experimental-check',
      'errors',
      '/blog/[slug]',
    ])
    expect(before.cliOutput).toContain('(/blog/hello)')
    await next.patchFile(
      page,
      (content) => content.replace("slug: 'hello'", "slug: 'renamed'"),
      async () => {
        await retry(async () => {
          const after = await next.runCommand([
            'experimental-check',
            'errors',
            '/blog/[slug]',
          ])
          expect(after.cliOutput).toContain('(/blog/renamed)')
        }, 30_000)
      }
    )
    // The file is back as it was: wait until the dev server has seen it.
    await retry(async () => {
      const restored = await next.runCommand([
        'experimental-check',
        'errors',
        '/blog/[slug]',
      ])
      expect(restored.cliOutput).toContain('(/blog/hello)')
    }, 30_000)
  })

  it('checks a path whose query has brackets, and refuses an argument that is not a path', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/streaming?filter[tag]=a',
    ])
    expect(result.code).toBe(0)
    expect(result.cliOutput).toMatch(
      /^\/streaming\?filter\[tag\]=a {2}200 {2}OK$/m
    )

    // A pattern given with a final slash or a query is still that route.
    const pattern = await next.runCommand([
      'experimental-check',
      'errors',
      '/blog/[slug]/?ref=home',
    ])
    expect(pattern.code).toBe(0)
    expect(pattern.cliOutput).toMatch(
      /^\/blog\/\[slug\]\/\?ref=home \(\/blog\/hello\?ref=home\) {2}200 {2}OK$/m
    )

    // The source of a route is not the directory of an application.
    const source = await next.runCommand([
      'experimental-check',
      '/streaming',
      'app/blocking',
    ])
    // A mistake in the command exits 2; errors in the application exit 1.
    expect(source.code).toBe(2)
    expect(source.cliOutput).toContain(
      'app/blocking is not a check, a path or the directory of the application.'
    )

    // The name of a check can follow the paths.
    const after = await next.runCommand([
      'experimental-check',
      '/streaming',
      'errors',
    ])
    expect(after.code).toBe(0)
    expect(after.cliOutput).toMatch(/^\/streaming {2}200 {2}OK$/m)

    const typo = await next.runCommand(['experimental-check', 'streaming'])
    expect(typo.code).toBe(2)
    expect(typo.cliOutput).toContain(
      'A path starts with a slash: next experimental-check /streaming'
    )

    const option = await next.runCommand([
      'experimental-check',
      '/streaming',
      '--bogus',
    ])
    expect(option.code).toBe(2)

    const help = await next.runCommand(['experimental-check', '--help'])
    expect(help.code).toBe(0)
    expect(help.cliOutput).toContain('next experimental-check /dashboard')
  })

  it('reports validation separately for requests to the same path', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/streaming',
      '/streaming?bypass=1',
      '/blocking',
      '--json',
    ])

    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout).routes).toMatchObject([
      { route: '/streaming', status: 200, errors: [], validation: 'passed' },
      {
        route: '/streaming?bypass=1',
        status: 200,
        errors: [],
        validation: 'skipped',
      },
      {
        route: '/blocking',
        status: 200,
        validation: 'failed',
        errors: [
          expect.objectContaining({
            message: expect.stringContaining('encountered uncached data'),
            stack: expect.stringMatching(
              /app[\\/]blocking[\\/]page\.tsx:\d+:\d+/
            ),
          }),
        ],
      },
    ])
  })

  it('says where a route redirects to instead of passing it', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/moved',
    ])

    // No page was seen, so there is nothing to pass.
    expect(result.code).toBe(1)
    expect(result.cliOutput).toMatch(
      /^Checked 0 of 1 page\. Not checked: \/moved\./m
    )
    expect(result.cliOutput).toMatch(
      /^\/moved {2}307, redirects to \/streaming\. Not checked\./m
    )
    expect(result.cliOutput).not.toMatch(/OK +errors/)
  })

  it('does not take the redirect of a page for an error', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/sends-on',
      '/streaming',
      '--json',
    ])

    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      routes: [
        { outcome: 'not checked', redirect: '/streaming', errors: [] },
        { outcome: 'passed' },
      ],
    })
  })

  it('counts only the pages it saw', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/streaming',
      '/moved',
      '/feed',
    ])

    expect(result.code).toBe(0)
    expect(result.cliOutput).toMatch(
      /^\/feed {2}405\. Not checked: it answers 405 to a GET request/m
    )
    expect(result.cliOutput).toMatch(
      /^Checked 1 of 3 pages\. Not checked: \/moved, \/feed\. Warnings: config\./m
    )
  })

  it('does not follow a redirect to the same page with another query', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/account?team=unknown',
      '--cookie',
      'session=a',
      '--json',
    ])

    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      routes: [
        {
          route: '/account?team=unknown',
          outcome: 'not checked',
          redirect: '/account?team=default',
        },
      ],
    })
  })

  it('does not blame a page for a request it did not make', async () => {
    const [healthy, broken] = await Promise.all([
      next.runCommand(['experimental-check', 'errors', '/streaming', '--json']),
      next.runCommand(['experimental-check', 'errors', '/throws', '--json']),
      // An open browser that loads another page.
      ...Array.from({ length: 20 }, async (_, i) => {
        await new Promise((resolve) => setTimeout(resolve, i * 150))
        await next.fetch('/throws')
      }),
    ])

    expect(JSON.parse(healthy.stdout)).toMatchObject({
      ok: true,
      routes: [{ route: '/streaming', outcome: 'passed', errors: [] }],
      otherErrors: [],
      otherRequests: [{ route: '/throws', message: 'Thrown while rendering' }],
    })
    expect(JSON.parse(broken.stdout)).toMatchObject({
      ok: false,
      routes: [{ route: '/throws', outcome: 'failed' }],
    })
  })

  it('writes a long result to a pipe in full', async () => {
    const paths = Array.from(
      { length: 100 },
      (_, i) => `/moved?i=${i}&${'x'.repeat(900)}`
    )
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      ...paths,
      '--json',
    ])

    expect(JSON.parse(result.stdout).routes.at(-1).route).toBe(paths.at(-1))
  })

  it('opens a page with the cookies it is given, and never prints their values', async () => {
    const signedOut = await next.runCommand([
      'experimental-check',
      'errors',
      '/account',
    ])
    expect(signedOut.cliOutput).toMatch(/^\/account {2}307, redirects to/m)
    expect(signedOut.cliOutput).toContain(
      'If a redirect needs a signed-in user, add --cookie with a cookie file or "name=value" to: next experimental-check errors /account'
    )

    const signedIn = await next.runCommand([
      'experimental-check',
      'errors',
      '/account',
      '/throws',
      '--cookie',
      'session=s3cr3t',
      '--cookie',
      'team=x',
    ])
    expect(signedIn.cliOutput).toMatch(/^\/account {2}200 {2}OK$/m)
    // The command for a finding names the cookies without their values.
    expect(signedIn.cliOutput).toContain('--cookie "session=<value>"')
    expect(signedIn.cliOutput).not.toContain('s3cr3t')

    const invalid = await next.runCommand([
      'experimental-check',
      '/account',
      '--cookie',
      'secret-value',
    ])
    expect(invalid.code).toBe(2)
    expect(invalid.cliOutput).toContain(
      'Pass a cookie as --cookie "name=value"'
    )
    expect(invalid.cliOutput).not.toContain('secret-value')

    const placeholder = await next.runCommand([
      'experimental-check',
      '/account',
      '--cookie',
      'session=<value>',
    ])
    expect(placeholder.code).toBe(2)
    expect(placeholder.cliOutput).toContain('Replace <value> in --cookie')
  })

  it('reads cookies from a Playwright storageState or a cookie jar', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'next-check-'))
    const state = path.join(dir, 'auth.json')
    const jar = path.join(dir, 'cookies.txt')
    const cookie = (name: string, value: string, domain = 'localhost') => ({
      name,
      value,
      domain,
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: false,
      sameSite: 'Lax',
    })
    await writeFile(
      state,
      JSON.stringify({
        cookies: [
          cookie('session', 'other', 'example.com'),
          cookie('session', 's3cr3t'),
          cookie('team', 'x'),
        ],
        origins: [],
      })
    )
    await writeFile(
      jar,
      [
        '# Netscape HTTP Cookie File',
        '#HttpOnly_localhost\tFALSE\t/\tFALSE\t0\tsession\ts3cr3t',
        'localhost\tFALSE\t/\tFALSE\t0\tteam\tx',
        '',
      ].join('\n')
    )
    try {
      for (const file of [state, jar]) {
        const result = await next.runCommand([
          'experimental-check',
          'errors',
          '/account',
          '/throws',
          '--cookie',
          file,
        ])
        expect(result.cliOutput).toMatch(/^\/account {2}200 {2}OK$/m)
        expect(result.cliOutput).toContain(file)
        expect(result.cliOutput).not.toContain('s3cr3t')
      }
      await writeFile(jar, 's3cr3t is not a cookie jar')
      const invalid = await next.runCommand([
        'experimental-check',
        '/account',
        '--cookie',
        jar,
      ])
      expect(invalid.code).toBe(2)
      expect(invalid.cliOutput).not.toContain('s3cr3t')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('records how the command was used, without paths', async () => {
    const result = await next.runCommand(
      ['experimental-check', 'errors', '/throws', '--json'],
      { env: { NEXT_TELEMETRY_DISABLED: '', NEXT_TELEMETRY_DEBUG: '1' } }
    )
    const events = result.stderr
      .split('[telemetry] ')
      .slice(1)
      .map((event) => JSON.parse(event))
    expect(
      events.find(({ eventName }) => eventName === 'NEXT_EXPERIMENTAL_CHECK')
        .payload
    ).toEqual({
      check: 'errors',
      pathCount: 1,
      durationMilliseconds: expect.any(Number),
      browserFound: null,
      errorCount: 1,
      browserErrorCount: 0,
      consoleWarningCount: 0,
      layoutShiftCount: 0,
      emptyShellCount: 0,
      lintErrorCount: 0,
      lintWarningCount: 0,
    })
  })

  it('says how to use the command when no path is given', async () => {
    const result = await next.runCommand(['experimental-check'])

    expect(result.code).toBe(2)
    expect(result.cliOutput).toContain('next experimental-check /dashboard')
    expect(result.cliOutput).toContain('next experimental-check --help')
  })

  it('says what was checked, and leaves out the other routes', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'errors',
      '/streaming',
    ])

    expect(result.code).toBe(0)
    expect(result.cliOutput).toMatch(/^\/streaming {2}200 {2}OK$/m)
    expect(result.cliOutput).toContain('Checked 1 of 1 page.')
    expect(result.cliOutput).not.toContain('/account')
    // A clean result is not a cue to build.
    expect(result.cliOutput).not.toContain('next build')
  })

  it('names the command that checks one finding again, as a shell takes it', async () => {
    const result = await next.runCommand([
      'experimental-check',
      '/throws?tab=a&b=c',
    ])

    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain(
      "After fixing, run: next experimental-check errors '/throws?tab=a&b=c'"
    )
  })
})
