import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'

describe('parameter matching type validation', () => {
  const { next, isNextStart, skipped } = nextTestSetup({
    files: path.join(__dirname, 'fixtures', 'type-invalid-param-below'),
    skipStart: true,
    skipDeployment: true,
  })

  if (skipped || !isNextStart) {
    it.skip('only runs during production builds', () => {})
    return
  }

  beforeAll(async () => {
    await next.build().catch(() => {})
  })

  it('constrains matching keys to params visible to the exporting module', () => {
    expect(next.cliOutput).toContain('Failed to type check.')
    expect(next.cliOutput).toMatch(
      /Type '"category"' does not satisfy the constraint 'never'/
    )
  })
})

describe('parameter matching static export validation', () => {
  const { next, isNextStart, skipped } = nextTestSetup({
    files: path.join(__dirname, 'fixtures', 'export-open-param'),
    skipStart: true,
    skipDeployment: true,
  })

  if (skipped || !isNextStart) {
    it.skip('only runs during production builds', () => {})
    return
  }

  beforeAll(async () => {
    await next.build().catch(() => {})
  })

  it('requires every exported param to be explicitly closed for now', () => {
    expect(next.cliOutput).toContain(
      'must configure parameter "lang" as "not-found"'
    )
  })
})

describe('parameter matching fallback validation', () => {
  const { next, isNextStart, skipped } = nextTestSetup({
    files: path.join(__dirname, 'fixtures', 'empty-fallback'),
    skipStart: true,
    skipDeployment: true,
  })

  if (skipped || !isNextStart) {
    it.skip('only runs during production builds', () => {})
    return
  }

  beforeAll(async () => {
    await next.build().catch(() => {})
  })

  it('does not downgrade an explicitly configured fallback to blocking', () => {
    expect(next.cliOutput).toContain(
      'Error occurred prerendering page "/t1/[bottom]"'
    )
  })
})
