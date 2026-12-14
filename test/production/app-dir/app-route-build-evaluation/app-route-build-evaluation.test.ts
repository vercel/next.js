import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Turbopack's local build can skip loading request-time route modules.
// The dynamic and revalidate segment configs require Cache Components off.
// @force-gate turbopack && !cacheComponents
describe('app route evaluation alongside App and Pages Router pages', () => {
  const { next } = nextTestSetup({ files: `${__dirname}/mixed` })

  let buildOutput: string
  beforeAll(() => {
    // Snapshot before any requests can trigger module evaluation.
    buildOutput = next.cliOutput
  })

  it.each([
    ['ordinary', 'GET'],
    ['post', 'POST'],
    ['dynamic', 'GET'],
  ])('defers evaluation of /%s until a %s request', async (route, method) => {
    const marker = `evaluated handler: ${route}`
    expect(buildOutput).not.toContain(marker)
    const response = await next.fetch(`/${route}`, { method })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(route)
    await retry(() => expect(next.cliOutput).toContain(marker))
  })

  it('still prerenders ISR, force-static and generated paths', async () => {
    const { routes } = await next.readJSON('.next/prerender-manifest.json')
    expect(routes['/isr'].initialRevalidateSeconds).toBe(3600)
    expect(routes['/static'].initialRevalidateSeconds).toBe(false)
    expect(routes['/generated/built']).toBeDefined()
    expect(await next.readFile('.next/server/app/generated/built.body')).toBe(
      'built'
    )
  })

  it('still serves both kinds of pages', async () => {
    expect((await next.render$('/'))('p').text()).toBe('hello world')
    expect((await next.render$('/legacy'))('p').text()).toBe('legacy page')
  })
})

// @force-gate turbopack && !cacheComponents
describe('app route evaluation without pages', () => {
  const { next } = nextTestSetup({
    files: `${__dirname}/routes-only`,
    skipStart: true,
  })

  it('does not import a helper for a grouped dynamic route during build', async () => {
    const { exitCode } = await next.build({ env: { TEST_BUILD_ONLY: '1' } })
    expect(exitCode).toBe(0)
    await next.start({ skipBuild: true })
    try {
      const response = await next.fetch('/items/42')
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('item 42')
    } finally {
      await next.stop()
    }
  })

  it('still rejects aliased segment config', async () => {
    await next.patchFile(
      'app/alias/route.js',
      `
      const mode = 'force-static'
      export { mode as dynamic }
      export function GET() { return new Response('alias') }
    `,
      async () => {
        const { exitCode, cliOutput } = await next.build()
        expect(exitCode).toBe(1)
        expect(cliOutput).toContain("mustn't be reexported")
      }
    )
  })

  it('still rejects invalid route config', async () => {
    await next.patchFile(
      'app/invalid/route.js',
      `
      export const maxDuration = -1
      export function POST() { return new Response('invalid') }
    `,
      async () => {
        const { exitCode, cliOutput } = await next.build()
        expect(exitCode).toBe(1)
        expect(cliOutput).toContain('maxDuration')
        expect(cliOutput.replace(/\\/g, '/')).toContain('app/invalid/route.js')
      }
    )
  })
})
