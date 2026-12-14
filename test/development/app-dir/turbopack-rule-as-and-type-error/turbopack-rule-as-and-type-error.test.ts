import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Webpack does not use turbopack.rules.
// @force-gate turbopack
describe('turbopack-rule-as-and-type-error', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('reports a configuration error when a rule specifies both as and type', async () => {
    const res = await next.fetch('/')
    expect(res.status).toBe(500)

    await retry(() => {
      expect(next.cliOutput).toContain(
        '`as` and `type` cannot be combined in a Turbopack rule: *.data'
      )
    })
  })
})
