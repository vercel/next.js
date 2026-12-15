import type { Segment as FlightRouterStateSegment } from '../app-router-types'
import {
  appendSegmentRequestKeyPart,
  createSegmentRequestKeyPart,
  type SegmentRequestKey,
} from './segment-value-encoding'

function decodeSegmentKeyPart(keyPart: string) {
  expect(keyPart.startsWith('!')).toBe(true)
  const base64url = keyPart.slice(1)
  expect(base64url).not.toMatch(/[+/=]/)
  return Buffer.from(base64url, 'base64url').toString('utf8')
}

describe('createSegmentRequestKeyPart', () => {
  it('leaves a simple ASCII segment unchanged', () => {
    expect(createSegmentRequestKeyPart('blog')).toBe('blog')
  })

  it('keeps the existing encoding for a segment btoa can already handle', () => {
    // 'café' is U+00E9, inside btoa's range. Its key must not change.
    expect(createSegmentRequestKeyPart('café')).toBe('!Y2Fm6Q')
  })

  it('encodes a segment with characters above U+00FF instead of throwing', () => {
    // 'خدمات' is an Arabic route segment. btoa() throws InvalidCharacterError on it,
    // which failed the build for any app with a non-Latin route.
    const keyPart = createSegmentRequestKeyPart('خدمات')
    expect(keyPart).toBe('!2K7Yr9mF2KfYqg')
    expect(decodeSegmentKeyPart(keyPart)).toBe('خدمات')
  })

  it('round-trips other non-Latin scripts and keeps segments distinct', () => {
    expect(decodeSegmentKeyPart(createSegmentRequestKeyPart('тест'))).toBe('тест')
    expect(decodeSegmentKeyPart(createSegmentRequestKeyPart('مقال'))).toBe(
      'مقال'
    )
    expect(createSegmentRequestKeyPart('مقال')).not.toBe(
      createSegmentRequestKeyPart('خدمات')
    )
  })

  it('encodes the name of a dynamic segment', () => {
    const segment = [
      'مقال',
      'value',
      'd',
      null,
    ] as unknown as FlightRouterStateSegment
    expect(createSegmentRequestKeyPart(segment)).toBe('$d$!2YXZgtin2YQ')
  })

  it('still special-cases the not-found segment', () => {
    expect(createSegmentRequestKeyPart('/_not-found')).toBe('_not-found')
  })
})

describe('appendSegmentRequestKeyPart', () => {
  it('encodes a non-Latin parallel route key', () => {
    const key = appendSegmentRequestKeyPart(
      '' as SegmentRequestKey,
      'خدمات',
      createSegmentRequestKeyPart('blog')
    )
    expect(key).toBe('/@!2K7Yr9mF2KfYqg/blog')
  })
})
