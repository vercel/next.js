/**
 * #103723: the `_rsc` cache-busting value is base64url, whose `-` character can
 * appear twice in a row (`--`), which SQL-injection WAF rules read as a comment
 * marker and block the request. The value is an opaque hash that is only ever
 * compared for equality, so it must simply avoid `--`: `+` maps to `~` instead
 * of `-`.
 */
import { describe, expect, it } from 'vitest'
import {
  computeCacheBustingSearchParam,
} from './cache-busting-search-param'

describe('computeCacheBustingSearchParam', () => {
  it('never produces a value containing the SQL comment marker --', async () => {
    // A deterministic spread of inputs; any `+` bytes in the digest would have
    // mapped to `-` under the old base64url encoding.
    for (let i = 0; i < 200; i++) {
      const value = await computeCacheBustingSearchParam(
        '0',
        '/_tree',
        JSON.stringify(['', {}, { children: ['slug', {}] }]) + `#${i}`,
        `/page-${i}`
      )
      expect(value).not.toContain('--')
    }
  })

  it('stays URL-safe and free of base64 padding', async () => {
    const value = await computeCacheBustingSearchParam('1', undefined, undefined, '/x')
    expect(value).toMatch(/^[A-Za-z0-9_~]+$/)
  })
})
