import { computeCacheBustingSearchParam } from './cache-busting-search-param'

describe('computeCacheBustingSearchParam', () => {
  it('encodes the digest as hex so the value is alphanumeric only', async () => {
    // This input's truncated digest base64url-encodes to a value containing
    // `--` (`qQNpYWCJWm--6XSB`), which SQL injection WAF rules flag.
    await expect(
      computeCacheBustingSearchParam(
        '1',
        '/_tree',
        '%5B%22%22%2C%7B%7D%5D',
        '/route-269'
      )
    ).resolves.toBe('a903696160895a6fbee97481')
  })

  it('never emits `-`, `_`, or other non-alphanumeric characters', async () => {
    for (let i = 0; i < 200; i++) {
      const value = await computeCacheBustingSearchParam(
        '1',
        '/_tree',
        '%5B%22%22%2C%7B%7D%5D',
        `/route-${i}`
      )
      expect(value).toMatch(/^[0-9a-f]{24}$/)
    }
  })

  it('returns an empty string when there is nothing to bust', async () => {
    await expect(
      computeCacheBustingSearchParam(undefined, undefined, undefined, undefined)
    ).resolves.toBe('')
  })
})
