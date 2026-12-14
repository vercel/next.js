import { nextTestSetup } from 'e2e-utils'

describe('cross-page compilation errors', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('keeps a healthy page available after another page fails to compile', async () => {
    expect((await next.fetch('/ok')).status).toBe(200)
    expect((await next.fetch('/broken')).status).toBe(500)
    expect((await next.fetch('/ok')).status).toBe(200)
  })
})
