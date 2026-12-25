import { nextTestSetup } from 'e2e-utils'
import { listClientChunks } from 'next-test-utils'
import { join } from 'path'

describe('NEXT_HASH_SALT', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  /** Build with the given salt and return { chunks, images, css } filename lists. */
  async function buildWithSalt(salt: string) {
    await next.clean()
    await next.build({ env: { NEXT_HASH_SALT: salt } })
    const files = await listClientChunks(join(next.testDir, next.distDir))
    const chunks = files.filter(
      (f) => f.includes('/chunks/') && f.endsWith('.js')
    )
    const images = files.filter((f) => f.endsWith('.png'))
    const css = files.filter((f) => f.endsWith('.css'))
    return { chunks, images, css }
  }

  // Three builds: salt-a (twice for reproducibility check) and salt-b.
  let saltAFirst: Awaited<ReturnType<typeof buildWithSalt>>
  let saltASecond: Awaited<ReturnType<typeof buildWithSalt>>
  let saltB: Awaited<ReturnType<typeof buildWithSalt>>

  beforeAll(
    async () => {
      saltAFirst = await buildWithSalt('salt-a')
      saltASecond = await buildWithSalt('salt-a')
      saltB = await buildWithSalt('salt-b')
    },
    5 * 60 * 1000
  )

  it('should produce chunk files', () => {
    expect(saltAFirst.chunks.length).toBeGreaterThan(0)
  })

  it('same salt produces identical chunk filenames', () => {
    expect(saltAFirst.chunks.sort()).toEqual(saltASecond.chunks.sort())
  })

  it('different salt produces different chunk filenames', () => {
    expect(saltAFirst.chunks.sort()).not.toEqual(saltB.chunks.sort())
  })

  it('should produce image files', () => {
    expect(saltAFirst.images.length).toBeGreaterThan(0)
  })

  it('different salt produces different image filenames', () => {
    expect(saltAFirst.images.sort()).not.toEqual(saltB.images.sort())
  })

  it('same salt produces identical image filenames', () => {
    expect(saltAFirst.images.sort()).toEqual(saltASecond.images.sort())
  })

  it('should produce css files', () => {
    expect(saltAFirst.css.length).toBeGreaterThan(0)
  })

  it('different salt produces different css filenames', () => {
    expect(saltAFirst.css.sort()).not.toEqual(saltB.css.sort())
  })

  it('same salt produces identical css filenames', () => {
    expect(saltAFirst.css.sort()).toEqual(saltASecond.css.sort())
  })
})
