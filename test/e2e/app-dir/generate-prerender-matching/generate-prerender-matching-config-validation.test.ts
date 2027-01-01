import path from 'node:path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('parameter matching without a config opt-in', () => {
  const { next, skipped } = nextTestSetup({
    files: path.join(__dirname, 'fixtures', 'flag-disabled'),
    skipStart: true,
    skipDeployment: true,
  })

  if (skipped) {
    it.skip('skipped', () => {})
    return
  }

  beforeAll(async () => {
    await next.start()
  })

  it('uses the unstable export without a next.config flag', async () => {
    expect((await next.fetch('/en')).status).toBe(200)
    expect((await next.fetch('/fr')).status).toBe(404)
  })
})

describe('parameter matching cache components requirement', () => {
  if (process.env.__NEXT_CACHE_COMPONENTS === 'true') {
    it.skip('not applicable when Cache Components is forced on', () => {})
    return
  }

  const { next, isNextDev, skipped } = nextTestSetup({
    files: path.join(__dirname, 'fixtures', 'cache-components-disabled'),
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
      await next.fetch('/en')
    } else {
      await next.build().catch(() => {})
    }
  })

  it('requires Cache Components', async () => {
    await retry(() => {
      expect(next.cliOutput).toContain(
        'cannot use parameter matching without enabling `cacheComponents`'
      )
    })
  })
})
