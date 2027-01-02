import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'

const partialPrefetchingWarning =
  'Set `partialPrefetching` to either `true` or `false`.'

describe('next check', () => {
  const { next } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
    // The fixture omits partialPrefetching to exercise its config warning.
    env: { __NEXT_PARTIAL_PREFETCHING: 'false' },
  })

  beforeAll(async () => {
    // The dev server writes its lockfile, which next check finds it by, once
    // it has handled a request.
    await next.fetch('/')
    await retry(async () => {
      expect(await next.hasFile('.next/dev/lock')).toBe(true)
    })
  })

  it('starts a temporary server and releases it before the next check', async () => {
    await next.stop()
    try {
      for (const route of ['/streaming', '/blog/hello']) {
        const result = await next.runCommand([
          'check',
          'route',
          route,
          '--no-browser',
          '--json',
        ])
        expect(result.code).toBe(0)
        expect(JSON.parse(result.stdout)).toMatchObject({
          devServer: 'started',
          routes: [{ route, status: 200, errors: [], validation: 'passed' }],
        })
      }
    } finally {
      await next.start()
    }
  })

  it('reports the errors of each path given and exits with an error', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/',
      '/streaming',
      '/blocking',
      '/throws',
      '/blog/[slug]',
      '/users/[id]',
      '--no-browser',
    ])

    expect(result.code).toBe(1)
    expect(result.cliOutput).toMatch(/✓ \/ {2}200/)
    expect(result.cliOutput).toMatch(/✓ \/streaming {2}200/)
    // A blocking route answers 200: only dev validation reports it.
    expect(result.cliOutput).toMatch(/✗ \/blocking {2}200/)
    expect(result.cliOutput).toContain(
      'Next.js encountered uncached data during prerendering'
    )
    expect(result.cliOutput).toMatch(/app[\\/]blocking[\\/]page\.tsx:\d+:\d+/)
    expect(result.cliOutput).toContain('Cache Components validation: failed')
    expect(result.cliOutput).toMatch(/✗ \/throws {2}500/)
    // A Route Handler is not a page: it is not requested.
    expect(result.cliOutput).not.toContain('/feed')
    expect(result.cliOutput).toContain('Thrown while rendering')
    // A dynamic route is requested with a path from generateStaticParams.
    expect(result.cliOutput).toMatch(
      /✓ \/blog\/\[slug\] \(\/blog\/hello\) {2}200/
    )
    expect(result.cliOutput).toMatch(/- \/users\/\[id\] {2}skipped/)
    expect(result.cliOutput).toContain(
      "Errors found. Fix them and run next check route / /streaming /blocking /throws '/blog/[slug]' '/users/[id]' --no-browser again."
    )
    // What a check leaves out follows a clean check.
    expect(result.cliOutput).not.toContain('Not covered:')
  })

  it('without a route, says what to pass in one line', async () => {
    const result = await next.runCommand(['check', 'route'])

    expect(result.code).toBe(2)
    // One sentence and the docs page with what works in development and what
    // needs a build.
    expect(result.cliOutput).toContain(
      'Pass the paths your change affects, such as next check route /dashboard /settings. What a check covers and what needs a production build: https://nextjs.org/docs/app/api-reference/cli/next#development-or-a-production-build'
    )
  })

  it('after a clean check, lists the routes it left out and what to do next', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/streaming',
      '/blog/hello',
      '--no-browser',
    ])

    expect(result.code).toBe(0)
    // The result names what rendered and what was looked at, not "no errors".
    expect(result.cliOutput).toContain(
      'Checked: server errors, Cache Components validation.'
    )
    // The command to run again keeps its options.
    expect(result.cliOutput).toContain(
      'Run next check route /streaming /blog/hello --no-browser again after your next change.'
    )
    // What a clean check leaves out, once, as a list and not as steps. The
    // other routes are counted, not listed: an app can have thousands.
    expect(result.cliOutput).toContain('Not covered:')
    expect(result.cliOutput).toContain(
      '- Hydration and client errors: --no-browser.'
    )
    expect(result.cliOutput).toContain(
      '- 8 other routes. Check any your change affects, for example next check route / /blocking'
    )
    // Whichever browser the agent has, with the pages of the dev server that
    // is still running named in full.
    expect(result.cliOutput).toContain(
      `- Layout and interactions. Test them on next dev, not on next start: open ${next.url}/streaming ${next.url}/blog/hello in the browser you already have, built in or browser automation.`
    )
    expect(result.cliOutput).not.toContain('such as Playwright')
    // Nothing is claimed about caching: it differs by where the app runs.
    expect(result.cliOutput).not.toContain('use cache')
    // Playwright is named where it is needed: for `instant()`.
    expect(result.cliOutput).toContain(
      "- What a route's prefetch contains: instant() from @next/playwright. https://nextjs.org/docs/app/guides/testing/playwright"
    )
    // A clean result is not a cue to build: when to build is in the agent
    // rules.
    expect(result.stdout).not.toContain('next build')
    // agent-browser is named for the case it is for.
    expect(result.cliOutput).toContain(
      'For React components and Suspense boundaries: agent-browser, if it is installed. https://nextjs.org/docs/app/guides/ai-agents/react-introspection'
    )
    // Links only where a line names an API or a tool.
    expect(result.cliOutput).not.toContain('directives/use-cache')
    expect(result.cliOutput).not.toContain('node_modules')
    // Nothing to skip: the browser was not used.
    expect(result.cliOutput).not.toContain('in a headless browser')
  })

  it('after a failed check, says which command to run again', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/streaming',
      '/throws',
      '--no-browser',
    ])

    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain(
      'Errors found. Fix them and run next check route /streaming /throws --no-browser again.'
    )
    expect(result.cliOutput).not.toContain('Not covered:')
  })

  it('checks the routes it is given', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/streaming',
      '/throws',
      '/blog/hello',
      '--no-browser',
      '--json',
    ])

    expect(result.code).toBe(1)
    expect(JSON.parse(result.cliOutput).routes).toEqual([
      {
        route: '/streaming',
        status: 200,
        errors: [],
        rendering: 'partial-prerender',
        validation: 'passed',
      },
      {
        route: '/throws',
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
        status: 200,
        errors: [],
        rendering: 'static',
        validation: 'passed',
      },
    ])
  })

  it('checks one route and reports it as JSON', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/streaming',
      '--no-browser',
      '--json',
    ])

    expect(result.code).toBe(0)
    expect(JSON.parse(result.cliOutput)).toEqual({
      ok: true,
      devServer: 'running',
      routes: [
        {
          route: '/streaming',
          status: 200,
          errors: [],
          rendering: 'partial-prerender',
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
      notChecked: [
        '/',
        '/blocking',
        '/blocking-allowed',
        '/blog/[slug]',
        '/client-error',
        '/console-warning',
        '/hydration',
        '/throws',
        '/users/[id]',
      ],
    })
  })

  it('prints config warnings without failing a healthy route', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/streaming',
      '--no-browser',
    ])

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain('next.config warning:')
    expect(result.cliOutput).toContain(partialPrefetchingWarning)
  })

  it('checks a dynamic route without generateStaticParams when given a path', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/users/1',
      '--no-browser',
      '--json',
    ])

    expect(result.code).toBe(0)
    expect(JSON.parse(result.cliOutput).routes).toEqual([
      {
        route: '/users/1',
        status: 200,
        errors: [],
        rendering: 'partial-prerender',
        validation: 'passed',
      },
    ])
  })

  it('reports what only a browser shows', async () => {
    const result = await next.runCommand(
      [
        'check',
        'route',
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
    // What the browser returned is counted: with none, the result says the
    // next check can skip the browser.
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
    // A server error is reported once, not again from the browser.
    expect(route('/throws').errors).toEqual([
      expect.objectContaining({
        name: 'Error',
        message: 'Thrown while rendering',
        stack: expect.any(String),
      }),
    ])
  }, 240_000)

  it('checks a page in the browser that replaces its URL when it loads', async () => {
    const result = await next.runCommand(
      ['check', 'route', '/console-warning?replace', '--json'],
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
      ['check', 'route', '/streaming', '--json'],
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

  it('fails a path that no route of the app serves', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/does-not-exist',
      '--no-browser',
    ])
    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain('/does-not-exist  404')
    expect(result.cliOutput).toContain('The app has no page at this path.')
  })

  it('fails a path that no route serves when the browser loads it too', async () => {
    const result = await next.runCommand(
      ['check', 'route', '/does-not-exist'],
      { env: { CHROME_PATH: require('playwright').chromium.executablePath() } }
    )
    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain('The app has no page at this path.')
  })

  it('keeps warnings separate for two queries on the same page', async () => {
    const result = await next.runCommand(
      [
        'check',
        'route',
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
      ['check', 'route', '/client-error', '/hydration', '/streaming', '--json'],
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

  it('does not request a path that resolves to another host', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '//example.com/',
      '--no-browser',
      '--json',
    ])

    expect(result.code).toBe(1)
    expect(JSON.parse(result.cliOutput).routes).toEqual([
      { route: '//example.com/', status: null, errors: [] },
    ])
  })

  it('does not report an error again that an earlier check reported', async () => {
    await next.runCommand(['check', 'route', '/throws', '--no-browser'])
    const result = await next.runCommand([
      'check',
      'route',
      '/streaming',
      '--no-browser',
      '--json',
    ])

    expect(JSON.parse(result.cliOutput).otherErrors).toEqual([])
  })

  it('reports the errors of a rewritten path under the path that was asked for', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/streaming',
      '/rewritten',
      '--no-browser',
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
        status: 200,
        errors: [],
        rendering: 'partial-prerender',
        validation: 'passed',
      },
      {
        route: '/rewritten',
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
      'check',
      'route',
      '/post/hello?ref=home',
      '--no-browser',
    ])

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain(
      '/post/hello?ref=home (rewritten to /blog/[slug])  200'
    )
    // The route the path rendered is not listed as left out.
    expect(result.cliOutput).not.toContain('/blog/[slug],')
  })

  it('checks a pattern with the path it generates now, not one it generated before', async () => {
    const page = 'app/blog/[slug]/page.tsx'
    const before = await next.runCommand([
      'check',
      'route',
      '/blog/[slug]',
      '--no-browser',
    ])
    expect(before.cliOutput).toContain('(/blog/hello)')
    await next.patchFile(
      page,
      (content) => content.replace("slug: 'hello'", "slug: 'renamed'"),
      async () => {
        await retry(async () => {
          const after = await next.runCommand([
            'check',
            'route',
            '/blog/[slug]',
            '--no-browser',
          ])
          expect(after.cliOutput).toContain('(/blog/renamed)')
        }, 30_000)
      }
    )
    // The file is back as it was: wait until the dev server has seen it.
    await retry(async () => {
      const restored = await next.runCommand([
        'check',
        'route',
        '/blog/[slug]',
        '--no-browser',
      ])
      expect(restored.cliOutput).toContain('(/blog/hello)')
    }, 30_000)
  })

  it('checks a path whose query has brackets, and refuses an argument that is not a path', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/streaming?filter[tag]=a',
      '--no-browser',
    ])
    expect(result.code).toBe(0)
    expect(result.cliOutput).toMatch(/✓ \/streaming\?filter\[tag\]=a {2}200/)

    // A pattern given with a final slash or a query is still that route.
    const pattern = await next.runCommand([
      'check',
      'route',
      '/blog/[slug]/?ref=home',
      '--no-browser',
    ])
    expect(pattern.code).toBe(0)
    expect(pattern.cliOutput).toMatch(
      /✓ \/blog\/\[slug\]\/\?ref=home \(\/blog\/hello\?ref=home\) {2}200/
    )

    // The source of a route is not the directory of an application.
    const source = await next.runCommand([
      'check',
      'route',
      '/streaming',
      'app/blocking',
    ])
    // A mistake in the command exits 2; errors in the application exit 1.
    expect(source.code).toBe(2)
    expect(source.cliOutput).toContain(
      'app/blocking is not a path or the directory of the application.'
    )

    const typo = await next.runCommand(['check', 'route', 'streaming'])
    expect(typo.code).toBe(2)
    expect(typo.cliOutput).toContain(
      'streaming is not a path or the directory of the application. A path starts with a slash: next check route /streaming'
    )

    // Without the subcommand an option must not hide the hint.
    const bare = await next.runCommand(['check', '/streaming', '--no-browser'])
    expect(bare.code).toBe(2)
    expect(bare.cliOutput).toContain(
      'To check paths, run next check route /streaming --no-browser'
    )

    const option = await next.runCommand([
      'check',
      'route',
      '/streaming',
      '--bogus',
    ])
    expect(option.code).toBe(2)

    const help = await next.runCommand(['check', 'route', '--help'])
    expect(help.code).toBe(0)
    expect(help.cliOutput).toContain('next check route /dashboard')
  })

  it('reports validation separately for requests to the same path', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/streaming',
      '/streaming?bypass=1',
      '/blocking',
      '--no-browser',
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
      'check',
      'route',
      '/moved',
      '--no-browser',
    ])

    expect(result.code).toBe(0)
    expect(result.cliOutput).toMatch(
      /- \/moved {2}307 redirects to \/streaming, not checked/
    )
    expect(result.cliOutput).not.toMatch(/✓ \/moved/)
    // A redirect is not a page to open in a browser.
    expect(result.stdout).not.toContain('Layout and interactions')
  })

  it('does not report a browser check when no path answered with a page', async () => {
    const result = await next.runCommand(['check', 'route', '/moved', '--json'])

    expect(result.code).toBe(0)
    const json = JSON.parse(result.stdout)
    expect(json.browser).toBe('no page')
    expect(json.browserMs).toBeUndefined()
  })

  it('opens a page with the fragment it was given', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/console-warning?hash#reviews',
      '--json',
    ])

    expect(JSON.parse(result.stdout).routes[0].warnings).toEqual([
      'Opened with #reviews',
    ])
  })

  it('opens a page without a fragment when none was given', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/console-warning?hash',
      '--json',
    ])

    // The check's own marker is not something the page reads.
    expect(JSON.parse(result.stdout).routes[0].warnings).toEqual([
      'Opened with ',
    ])
  })

  it('prints a command to run again that a shell takes as it is', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/streaming?tab=a&b=c',
      '--no-browser',
    ])

    expect(result.code).toBe(0)
    expect(result.cliOutput).toContain(
      "Run next check route '/streaming?tab=a&b=c' --no-browser again after your next change."
    )
  })

  it('says how each page rendered, as the route table of next build would', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/',
      '/streaming',
      '/throws',
      '/blocking-allowed',
      '--no-browser',
    ])

    // The whole page is in the static shell.
    expect(result.cliOutput).toMatch(/✓ \/ {2}200 {2}○ Static/)
    // A static shell, and content behind Suspense that streams in.
    expect(result.cliOutput).toMatch(
      /✓ \/streaming {2}200 {2}◐ Partial Prerender/
    )
    // No static shell at all, which the page allows with `instant = false`.
    expect(result.cliOutput).toMatch(/✓ \/blocking-allowed {2}200 {2}ƒ Dynamic/)
    // A page that threw did not render: nothing is said about it.
    expect(result.cliOutput).toMatch(/✗ \/throws {2}500\n/)
  })
})
