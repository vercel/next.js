import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'

const partialPrefetchingWarning =
  'Set `partialPrefetching` to either `true` or `false`.'

describe('next check', () => {
  const { next } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
    // The fixture omits partialPrefetching to exercise its config warning.
    // NODE_PATH: keep pnpm's workspace packages out of the test app's module
    // search path.
    env: { __NEXT_PARTIAL_PREFETCHING: 'false', NODE_PATH: '' },
  })

  beforeAll(async () => {
    // The dev server writes its lockfile, which next check finds it by, once
    // it has handled a request.
    await next.fetch('/')
    await retry(async () => {
      expect(await next.hasFile('.next/dev/lock')).toBe(true)
    })
  })

  it('with --all, reports the errors of every route and exits with an error', async () => {
    const result = await next.runCommand(['check', '--all', '--no-browser'])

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
    expect(result.cliOutput).toContain('Thrown while rendering')
    // A dynamic route is requested with a path from generateStaticParams.
    expect(result.cliOutput).toMatch(
      /✓ \/blog\/\[slug\] \(\/blog\/hello\) {2}200/
    )
    expect(result.cliOutput).toMatch(/- \/users\/\[id\] {2}skipped/)
    expect(result.cliOutput).toContain(
      'Errors found. Fix them and run next check --all again.'
    )
    // Every route was checked, and the next steps follow a clean check.
    expect(result.cliOutput).not.toContain('Not checked:')
    expect(result.cliOutput).not.toContain('Next:')
  })

  it('without a route, says what to pass and when a production build is useful', async () => {
    const result = await next.runCommand(['check'])

    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain(
      'Pass the routes your change can affect, in one command'
    )
    expect(result.cliOutput).toContain(
      'Run next build once at the end, after the last change'
    )
    // The docs page with what works in development and what needs a build.
    expect(result.cliOutput).toContain(
      'See node_modules/next/dist/docs/app/api-reference/cli/next.md'
    )
  })

  it('after a clean check, lists the routes it left out and what to do next', async () => {
    const result = await next.runCommand([
      'check',
      '/streaming',
      '/blog/hello',
      '--no-browser',
    ])

    expect(result.code).toBe(0)
    // A path given for a dynamic route covers its pattern.
    expect(result.cliOutput).toContain(
      'Not checked: /, /blocking, /blocking-allowed, /client-error, /console-warning, /hydration, /throws, /users/[id].' +
        ' Check the ones your change can affect, in one command, such as next check / /blocking.'
    )
    expect(result.cliOutput).toContain('Next:')
    expect(result.cliOutput).toContain('Interactions, layout and focus:')
    expect(result.cliOutput).toContain(
      'assert it on next dev with instant() from @next/playwright'
    )
    expect(result.cliOutput).toContain(
      'link prefetching only runs in production'
    )
    // Each next step names the bundled docs page it comes from.
    expect(result.cliOutput).toContain(
      'See node_modules/next/dist/docs/app/guides/ai-agents/index.md'
    )
    expect(result.cliOutput).toContain(
      'See node_modules/next/dist/docs/app/guides/testing/playwright.md'
    )
    expect(result.cliOutput).toContain(
      'Caching: "use cache" entries are reused on next dev too'
    )
    expect(result.cliOutput).toContain(
      'See node_modules/next/dist/docs/app/api-reference/directives/use-cache.md'
    )
    // A clean result is not a cue to build.
    expect(result.cliOutput).not.toContain('next build')
    // Nothing to skip: the browser was not used.
    expect(result.cliOutput).not.toContain('The headless browser found nothing')
  })

  it('after a failed check, says which command to run again', async () => {
    const result = await next.runCommand([
      'check',
      '/streaming',
      '/throws',
      '--no-browser',
    ])

    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain(
      'Errors found. Fix them and run next check /streaming /throws again.'
    )
    expect(result.cliOutput).toContain('Not checked: /, /blocking,')
    expect(result.cliOutput).not.toContain('Next:')
  })

  it('checks the routes it is given', async () => {
    const result = await next.runCommand([
      'check',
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
    // One browser start per route.
  }, 240_000)

  it('fails a path that no route of the app serves', async () => {
    const result = await next.runCommand([
      'check',
      '/does-not-exist',
      '--no-browser',
    ])
    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain('/does-not-exist  404')
    expect(result.cliOutput).toContain('The app has no page at this path.')
  })

  it('loads several routes in the browser at the same time', async () => {
    const result = await next.runCommand(
      ['check', '/client-error', '/hydration', '/streaming', '--json'],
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
    await next.runCommand(['check', '/throws', '--no-browser'])
    const result = await next.runCommand([
      'check',
      '/streaming',
      '--no-browser',
      '--json',
    ])

    expect(JSON.parse(result.cliOutput).otherErrors).toEqual([])
  })

  it('reports the errors of a rewritten path under the path that was asked for', async () => {
    const result = await next.runCommand([
      'check',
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

  it('reports validation separately for requests to the same path', async () => {
    const result = await next.runCommand([
      'check',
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
    const result = await next.runCommand(['check', '/moved', '--no-browser'])

    expect(result.code).toBe(0)
    expect(result.cliOutput).toMatch(
      /- \/moved {2}307 redirects to \/streaming, not checked/
    )
    expect(result.cliOutput).not.toMatch(/✓ \/moved/)
  })

  it('says how each page rendered, as the route table of next build would', async () => {
    const result = await next.runCommand([
      'check',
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
  it('reports a missing graph package and preserves the runtime result when enabled', async () => {
    const result = await next.runCommand(
      ['check', '/streaming', '--no-browser', '--json'],
      { env: { NEXT_TEST_ROUTE_GRAPH: '1' } }
    )

    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      routes: [{ route: '/streaming', status: 200, errors: [] }],
      browser: 'skipped',
      sourceNote: expect.stringContaining('@next/route-graph'),
    })
  })

  it('traces named pages by default when the graph package is installed', async () => {
    const modules = await mkdtemp(path.join(tmpdir(), 'next-check-modules-'))
    try {
      await mkdir(path.join(modules, '@next'))
      await symlink(
        path.resolve(__dirname, '../../../packages/next-route-graph'),
        path.join(modules, '@next/route-graph'),
        'junction'
      )
      const env = { NODE_PATH: modules }
      const args = ['check', '/streaming', '--no-browser', '--json']
      const result = await next.runCommand(args, { env })
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout).routes[0].source).toMatchObject({
        file: 'app/streaming/page.tsx',
        sites: expect.arrayContaining([
          expect.objectContaining({ label: 'await connection()' }),
        ]),
      })
      const optOut = await next.runCommand([...args, '--no-graph'], { env })
      expect(optOut.code).toBe(0)
      expect(JSON.parse(optOut.stdout).routes[0]).not.toHaveProperty('source')

      const disabled = await next.runCommand(args, {
        env: { ...env, NEXT_TEST_ROUTE_GRAPH: '0' },
      })
      expect(disabled.code).toBe(0)
      expect(JSON.parse(disabled.stdout).routes[0]).not.toHaveProperty('source')
    } finally {
      await rm(modules, { recursive: true, force: true })
    }
  })

})
