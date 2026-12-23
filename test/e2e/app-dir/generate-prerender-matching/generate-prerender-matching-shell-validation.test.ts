import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'
import { getDevCliValidationOutput } from 'e2e-utils/instant-validation'
import { retry } from 'next-test-utils'

describe('parameter matching generic shell validation', () => {
  const { next, isNextDev, skipped } = nextTestSetup({
    files: path.join(__dirname, 'fixtures', 'missing-fallback-seed'),
    skipStart: true,
    skipDeployment: true,
  })

  if (skipped) {
    it.skip('skipped', () => {})
    return
  }

  beforeAll(async () => {
    if (isNextDev) {
      await next.start()
      await next.fetch('/t1/b1')
    } else {
      await next.build().catch(() => {})
    }
  })

  it('validates the generic blocking shell when no example reaches fallback', async () => {
    await retry(() => {
      if (isNextDev) {
        expect(next.cliOutput).toContain(
          'encountered runtime data during prerendering'
        )
        expect(next.cliOutput).toContain('at TopLayout')
      } else {
        expect(next.cliOutput).toContain(
          'Error occurred prerendering page "/[top]/[bottom]"'
        )
      }
    })
  })
})

describe('parameter matching development shell validation', () => {
  const { next, isNextDev, skipped } = nextTestSetup({
    files: path.join(__dirname, 'fixtures', 'dev-shell-validation'),
    skipStart: true,
    skipDeployment: true,
    env: {
      NEXT_TEST_LOG_VALIDATION: '1',
    },
  })

  if (skipped || !isNextDev) {
    it.skip('only runs in development', () => {})
    return
  }

  beforeAll(async () => {
    await next.start()
  })

  async function renderAndWaitForValidation(pathname: string) {
    const outputIndex = next.cliOutput.length
    const response = await next.fetch(pathname)
    expect(response.status).toBe(200)

    return getDevCliValidationOutput(`http://n${pathname}`, () =>
      next.cliOutput.slice(outputIndex)
    )
  }

  it('uses the most-specific generated shape for an inferred generated value', async () => {
    const inferredKnown = await renderAndWaitForValidation('/inferred/t1/b2')
    expect(inferredKnown).not.toContain(
      'Error: Route "/inferred/[top]/[bottom]"'
    )
  })

  it('uses the most-specific generated shape for an inferred novel param', async () => {
    const inferredNovel = await renderAndWaitForValidation('/inferred/t2/b2')
    expect(inferredNovel).not.toContain(
      'Error: Route "/inferred/[top]/[bottom]"'
    )
  })

  it('uses the most-specific generated shape when no fallback is configured', async () => {
    const blockingOnlyNovel = await renderAndWaitForValidation(
      '/blocking-only/t2/b2'
    )
    expect(blockingOnlyNovel).not.toContain(
      'Error: Route "/blocking-only/[top]/[bottom]"'
    )
  })

  it('treats an explicitly blocking param as known', async () => {
    const blockingNovel = await renderAndWaitForValidation('/blocking/t2/b2')
    expect(blockingNovel).not.toContain(
      'Error: Route "/blocking/[top]/[bottom]"'
    )
  })

  it.each(['/fallback/t1/b1', '/fallback/t1/b2', '/fallback/t2/b2'])(
    'treats an explicitly fallback param as unknown for %s',
    async (pathname) => {
      const outputIndex = next.cliOutput.length
      await renderAndWaitForValidation(pathname)
      // Webpack's formatted stderr can arrive after the stdout validation
      // markers. Wait for the error from this request, not their pipe ordering.
      await retry(() => {
        expect(next.cliOutput.slice(outputIndex)).toContain(
          'Error: Route "/fallback/[top]/[bottom]"'
        )
      })
    }
  )
})
