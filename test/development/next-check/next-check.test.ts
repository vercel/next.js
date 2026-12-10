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

  it('reports the errors of every route and exits with an error', async () => {
    const result = await next.runCommand(['check', '--no-build'])

    expect(result.code).toBe(1)
    expect(result.cliOutput).toContain('using the running dev server')
    expect(result.cliOutput).toMatch(/✓ \/ {2}200/)
    expect(result.cliOutput).toMatch(/✓ \/streaming {2}200/)
    // A blocking route answers 200: only dev validation reports it.
    expect(result.cliOutput).toMatch(/✗ \/blocking {2}200/)
    expect(result.cliOutput).toContain(
      'Next.js encountered uncached data during prerendering'
    )
    expect(result.cliOutput).toMatch(/✗ \/throws {2}500/)
    expect(result.cliOutput).toContain('Thrown while rendering')
    expect(result.cliOutput).toMatch(/- \/blog\/\[slug\] {2}skipped/)
    expect(result.cliOutput).toContain('The production build was skipped.')
  })

  it('checks one route and reports it as JSON', async () => {
    const result = await next.runCommand([
      'check',
      '/streaming',
      '--no-build',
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
      build: 'skipped',
    })
  })

  it('checks a dynamic route when given a path for it', async () => {
    const result = await next.runCommand([
      'check',
      '/blog/hello',
      '--no-build',
      '--json',
    ])

    expect(result.code).toBe(0)
    expect(JSON.parse(result.cliOutput).routes).toEqual([
      { route: '/blog/hello', status: 200, errors: [] },
    ])
  })

  it('does not report an error again that an earlier check reported', async () => {
    await next.runCommand(['check', '/throws', '--no-build'])
    const result = await next.runCommand([
      'check',
      '/streaming',
      '--no-build',
      '--json',
    ])

    expect(JSON.parse(result.cliOutput).otherErrors).toEqual([])
  })
})
