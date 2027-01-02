import { nextTestSetup } from 'e2e-utils'
import { startStandalone } from '../runtime-path-tracing.test-utils'

// Keep this in a separate fixture build: conservative tracing of an unbound
// helper argument must not accidentally package the runtime-path-tracing files.
describe('tracing argument boundaries', () => {
  const { next, isNextStart } = nextTestSetup({
    files: __dirname,
    env: {
      TRACING_HELPER_PATH: './runtime/value.txt',
    },
  })

  const server: {
    standalone?: Awaited<ReturnType<typeof startStandalone>>
  } = {}

  beforeAll(async () => {
    if (isNextStart) {
      server.standalone = await startStandalone(next.testDir, next.env)
    }
  })

  afterAll(async () => {
    await server.standalone?.stop()
  })

  for (const [kind, argumentsToTest] of [
    ['nullish', ['omitted', 'undefined', 'null', 'environment']],
    ['parameter', ['omitted', 'undefined', 'environment']],
  ] as const) {
    for (const argument of argumentsToTest) {
      const expected =
        argument === 'environment' ? 'runtime helper\n' : 'default helper\n'
      const url = `/api/${kind}?argument=${argument}`

      it(`${kind}: ${argument} argument in the application`, async () => {
        const response = await next.fetch(url)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(expected)
      })

      // Only a local production build exposes a standalone tree to relocate.
      // @force-gate start
      it(`${kind}: ${argument} argument in relocated standalone output`, async () => {
        const response = await server.standalone!.fetch(url)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(expected)
      })
    }
  }

  it('preserves the real array callback index', async () => {
    const response = await next.fetch('/api/callback')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(['first: zero', 'second: one'])
  })

  // Only a local production build exposes a standalone tree to relocate.
  // @force-gate start
  it('preserves the callback index in relocated standalone output', async () => {
    const response = await server.standalone!.fetch('/api/callback')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(['first: zero', 'second: one'])
  })
})
