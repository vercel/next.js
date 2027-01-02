import { nextTestSetup } from 'e2e-utils'
import { startStandalone } from '../runtime-path-tracing.test-utils'

describe('runtime path tracing', () => {
  const { next, isNextStart } = nextTestSetup({
    files: __dirname,
    env: {
      TRACING_READ_PATH: './runtime/read.txt',
      TRACING_DIRECTORY: './runtime/directory',
      TRACING_JOIN_ROOT: './runtime/join',
      TRACING_EXECUTABLE:
        process.platform === 'win32' ? './runtime.cmd' : './runtime.sh',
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

  const cases = [
    ['read', 'default read\n', 'runtime read\n'],
    ['directory', '["default.txt"]', '["runtime.txt"]'],
    ['join', 'default join\n', 'runtime join\n'],
    ['spawn', 'default executable', 'runtime executable'],
  ]

  for (const [kind, defaultBody, runtimeBody] of cases) {
    for (const [label, query, expected] of [
      ['default', '', defaultBody],
      ['environment override', '?override', runtimeBody],
    ]) {
      // Response assertions stay active in deploy mode, where the deployment
      // packages traced files. Dev also checks the fixture's runtime semantics.
      it(`${kind}: ${label} in the application`, async () => {
        const response = await next.fetch(`/api/${kind}${query}`)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(expected)
      })

      // Only a local production build exposes a standalone tree to relocate.
      // @force-gate start
      it(`${kind}: ${label} in relocated standalone output`, async () => {
        const response = await server.standalone!.fetch(`/api/${kind}${query}`)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(expected)
      })
    }
  }

  for (const name of ['first', 'second']) {
    it(`keeps the bounded dynamic path ${name}`, async () => {
      const response = await next.fetch(`/api/bounded?name=${name}`)
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(`${name} bounded path\n`)
    })

    // Only a local production build exposes a standalone tree to relocate.
    // @force-gate start
    it(`keeps ${name} in relocated standalone output`, async () => {
      const response = await server.standalone!.fetch(
        `/api/bounded?name=${name}`
      )
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(`${name} bounded path\n`)
    })
  }
})
