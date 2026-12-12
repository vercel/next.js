import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'

describe('next check', () => {
  const { next } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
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
    expect(result.cliOutput).toMatch(/✗ \/throws {2}500/)
    expect(result.cliOutput).toContain('Thrown while rendering')
    // A dynamic route is requested with a path from generateStaticParams.
    expect(result.cliOutput).toMatch(
      /✓ \/blog\/\[slug\] \(\/blog\/hello\) {2}200/
    )
    expect(result.cliOutput).toMatch(/- \/users\/\[id\] {2}skipped/)
    expect(result.cliOutput).toMatch(
      /Use next build when you need a production build/
    )
  })

  it('prints the matching install command before starting graph mode without the package', async () => {
    const result = await next.runCommand([
      'check',
      '/streaming',
      '--route',
      'graph',
      '--url',
      'http://127.0.0.1:1',
    ])
    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain('install @next/route-graph in this app')
    expect(result.cliOutput).toMatch(
      /(?:install --save-dev|add --dev) (?:https:\/\/\S+\/|)@next\/route-graph/
    )
  })

  it('rejects graph mode with the whole-app check', async () => {
    const result = await next.runCommand(['check', '--all', '--route', 'graph'])
    expect(result.code).toBe(1)
    expect(result.cliOutput).toMatch(/cannot be used with/)
  })

  it('without a route, says what to pass and when a production build is useful', async () => {
    const result = await next.runCommand(['check'])

    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain('Pass the routes to check')
    expect(result.cliOutput).toMatch(
      /Use next build when you need a production build/
    )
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
      { route: '/streaming', status: 200, errors: [] },
      {
        route: '/throws',
        status: 500,
        errors: [{ name: 'Error', message: 'Thrown while rendering' }],
      },
      { route: '/blog/hello', status: 200, errors: [] },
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
      routes: [{ route: '/streaming', status: 200, errors: [] }],
      buildErrors: [],
      configErrors: [],
      otherErrors: [],
      browser: 'skipped',
    })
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
      { route: '/users/1', status: 200, errors: [] },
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

    expect(result.code).toBe(1)
    expect(route('/client-error').errors).toEqual([
      { name: 'Error', message: 'Thrown in the browser' },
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
      { name: 'Error', message: 'Thrown while rendering' },
    ])
    // One browser start per route.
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
      { route: '/streaming', status: 200, errors: [] },
      {
        route: '/rewritten',
        status: 500,
        errors: [
          expect.objectContaining({ message: 'Thrown while rendering' }),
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
})

describe('next check with the optional route graph', () => {
  const { next } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
    dependencies: { '@next/route-graph': 'workspace:*' },
  })

  it('uses the regular check unless the graph view is requested', async () => {
    const result = await next.runCommand([
      'check',
      '/streaming',
      '--no-browser',
      '--json',
    ])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.cliOutput).routes[0]).not.toHaveProperty('source')
  })

  it('includes source sites on a passing route and resolves a concrete dynamic path', async () => {
    const result = await next.runCommand([
      'check',
      '/streaming',
      '/users/1',
      '--route',
      'graph',
      '--no-browser',
      '--json',
    ])
    expect(result.code).toBe(0)
    const { routes } = JSON.parse(result.cliOutput)
    expect(routes[0]).toMatchObject({
      route: '/streaming',
      errors: [],
      source: {
        pattern: '/streaming',
        files: ['app/streaming/page.tsx'],
        reads: expect.arrayContaining([
          expect.objectContaining({
            site: 'await connection()',
            boundary: expect.stringContaining('app/streaming/page.tsx:'),
          }),
        ]),
      },
    })
    expect(routes[1].source.pattern).toBe('/users/[id]')
  })
})
