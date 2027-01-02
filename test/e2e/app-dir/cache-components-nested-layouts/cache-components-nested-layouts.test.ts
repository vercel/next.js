import { nextTestSetup } from 'e2e-utils'

describe('cache-components-nested-layouts', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('renders nested server layouts without an AbortSignal listener warning', async () => {
    const $ = await next.render$('/a/b/c/d/e')
    expect($('#leaf').parents('[data-layout]')).toHaveLength(5)
    expect(next.cliOutput).not.toMatch(
      /MaxListenersExceededWarning.*AbortSignal/
    )
  })
})
