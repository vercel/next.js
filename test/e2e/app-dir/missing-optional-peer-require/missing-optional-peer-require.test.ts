import path from 'path'
import { FileRef, nextTestSetup } from 'e2e-utils'

const missing = '@optional-peer-fixture/missing'

// Webpack intentionally emits an empty module instead of throwing at runtime.
// @force-gate turbopack
describe('optional peer requires', () => {
  const { next } = nextTestSetup({ files: __dirname })

  const serverRoutes = {
    'Node.js': '/optional-peer',
    Edge: '/api/optional-peer-edge',
  }

  for (const [runtime, route] of Object.entries(serverRoutes)) {
    it(`${runtime} resolves installed optional peers without reporting the missing one`, async () => {
      const response = await next.fetch(route)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        installed: 'real optional package',
      })
      expect(next.cliOutput).not.toContain(`Can't resolve '${missing}'`)
    })

    it(`${runtime} throws MODULE_NOT_FOUND when the missing require runs`, async () => {
      const response = await next.fetch(`${route}?loadMissing=1`)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        code: 'MODULE_NOT_FOUND',
        message: expect.stringContaining(missing),
      })
    })
  }

  it('resolves installed optional peers and throws MODULE_NOT_FOUND for missing ones in the browser', async () => {
    const browser = await next.browser('/optional-peer-client')
    await browser.elementByCss('button').click()
    const result = await browser.waitForElementByCss('#result').text()
    expect(JSON.parse(result)).toEqual({
      installed: 'real optional package',
      code: 'MODULE_NOT_FOUND',
      message: expect.stringContaining(missing),
    })
    expect(next.cliOutput).not.toContain(`Can't resolve '${missing}'`)
  })
})

// These cases inspect the exit status and diagnostics of the local production compiler.
// @force-gate turbopack && start
describe('Node.js server optional peer require diagnostics', () => {
  const { next } = nextTestSetup({
    files: {
      'app/optional-peer/route.js': new FileRef(
        path.join(__dirname, 'invalid/route.js')
      ),
      node_modules: new FileRef(path.join(__dirname, 'node_modules')),
    },
    skipStart: true,
  })

  it('still rejects a required package, invalid subpath, and missing ESM import', async () => {
    const { exitCode, cliOutput } = await next.build()
    expect(exitCode).not.toBe(0)
    expect(cliOutput).toContain(
      "Can't resolve '@optional-peer-fixture/required'"
    )
    expect(cliOutput).toContain(
      "Can't resolve '@optional-peer-fixture/installed/private'"
    )
    expect(cliOutput).toContain(`Can't resolve '${missing}'`)
  })
})
