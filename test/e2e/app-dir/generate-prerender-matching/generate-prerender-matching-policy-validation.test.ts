import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('parameter matching ordering validation', () => {
  const { next, isNextDev, skipped } = nextTestSetup({
    files: path.join(__dirname, 'fixtures', 'invalid-order'),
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
      await next.fetch('/en/t1/b1')
    } else {
      await next.build().catch(() => {})
    }
  })

  it('rejects incoherent policies after layout and page merging', async () => {
    await retry(() => {
      expect(next.cliOutput).toContain(
        'Expected parameters in this order: "not-found", "blocking", "fallback", then "dynamic"'
      )
    })
  })
})

describe('parameter matching dynamic validation', () => {
  const { next, isNextDev, skipped } = nextTestSetup({
    files: path.join(__dirname, 'fixtures', 'dynamic-prerender'),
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

  it('rejects generateStaticParams output at or below a dynamic param', async () => {
    await retry(() => {
      expect(next.cliOutput).toContain(
        'cannot prerender parameter "top" because parameter "top" is configured as "dynamic"'
      )
    })
  })
})
