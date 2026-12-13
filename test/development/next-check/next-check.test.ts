import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import path from 'path'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'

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

  it('reports a missing graph package and preserves the runtime result when enabled', async () => {
    const result = await next.runCommand(
      ['check', '/streaming', '--no-browser', '--json'],
      { env: { NEXT_TEST_ROUTE_GRAPH: '1' } }
    )

    expect(result.code).toBe(0)
    expect(JSON.parse(result.cliOutput)).toEqual({
      ok: true,
      devServer: 'running',
      routes: [{ route: '/streaming', status: 200, errors: [] }],
      buildErrors: [],
      configErrors: [],
      otherErrors: [],
      browser: 'skipped',
      sourceNote: expect.stringContaining('@vercel/turbograph'),
    })
  })

  it('traces with an installed graph package only when enabled', async () => {
    // Stand in for the separately distributed binary with a portable executable.
    // Only this invocation can resolve it. Node will execute the "query" fixture.
    const modules = await mkdtemp(path.join(tmpdir(), 'next-check-modules-'))
    try {
      const adapter = path.join(modules, '@next/route-graph')
      await mkdir(adapter, { recursive: true })
      for (const file of ['index.js', 'package.json']) {
        await copyFile(
          path.join(__dirname, '../../../packages/next-route-graph', file),
          path.join(adapter, file)
        )
      }
      const sdk = path.join(modules, '@vercel/turbograph')
      await mkdir(sdk, { recursive: true })
      await writeFile(
        path.join(sdk, 'package.json'),
        JSON.stringify({ version: '0.10.0' })
      )
      const pkg = path.join(
        modules,
        '@vercel',
        `turbograph-${process.platform}-${process.arch}`
      )
      await mkdir(pkg, { recursive: true })
      await copyFile(process.execPath, path.join(pkg, 'node.exe'))
      await writeFile(
        path.join(pkg, 'package.json'),
        JSON.stringify({
          version: '0.10.0',
          exports: {
            './package.json': './package.json',
            './bin/turbograph': './node.exe',
          },
        })
      )
      const report = {
        schema: 'turbograph-query/1',
        query: 'traps',
        exhaustive: true,
        results: [
          { kind: 'route', note: '/app/streaming/page.tsx', children: [] },
        ],
      }
      await next.patchFile(
        'query',
        `console.log(${JSON.stringify(JSON.stringify(report))})`,
        async () => {
          const env = {
            NODE_PATH: [modules, process.env.NODE_PATH]
              .filter(Boolean)
              .join(path.delimiter),
          }
          const args = ['check', '/streaming', '--no-browser', '--json']
          const disabled = await next.runCommand(args, { env })
          expect(disabled.code).toBe(0)
          expect(JSON.parse(disabled.stdout).routes[0]).not.toHaveProperty(
            'source'
          )
          const enabledEnv = { ...env, NEXT_TEST_ROUTE_GRAPH: '1' }
          const result = await next.runCommand(args, { env: enabledEnv })
          expect(result.code).toBe(0)
          expect(JSON.parse(result.stdout).routes[0].source.file).toBe(
            'app/streaming/page.tsx'
          )
          const optOut = await next.runCommand([...args, '--no-graph'], {
            env: enabledEnv,
          })
          expect(optOut.code).toBe(0)
          expect(JSON.parse(optOut.stdout).routes[0]).not.toHaveProperty(
            'source'
          )
        }
      )
    } finally {
      await rm(modules, { recursive: true, force: true })
    }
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
