import {
  appendSegmentRequestKeyPart,
  createSegmentRequestKeyPart,
  ROOT_SEGMENT_REQUEST_KEY,
} from './segment-value-encoding'

describe('segment-value-encoding', () => {
  it('keeps simple ASCII segments unencoded', () => {
    expect(createSegmentRequestKeyPart('dashboard')).toBe('dashboard')
    expect(createSegmentRequestKeyPart('/_not-found')).toBe('_not-found')
  })

  it('base64url-encodes unsafe ASCII segments without changing output', () => {
    expect(createSegmentRequestKeyPart('hello world')).toBe('!aGVsbG8gd29ybGQ')
    expect(createSegmentRequestKeyPart('(marketing)')).toBe('!KG1hcmtldGluZyk')
    expect(createSegmentRequestKeyPart('')).toBe('!')
  })

  it('does not collide between Latin-1 characters and UTF-8 multi-byte sequences', () => {
    const latin1Mojibake = createSegmentRequestKeyPart('\u00e6\u0097\u00a5')
    const kanji = createSegmentRequestKeyPart('日')
    expect(latin1Mojibake).not.toBe(kanji)
    expect(kanji).toBe('!' + Buffer.from('日', 'utf8').toString('base64url'))
  })

  it('UTF-8 encodes non-Latin-1 segments before base64url encoding', () => {
    const encoded = createSegmentRequestKeyPart('日本語')
    expect(encoded.startsWith('!')).toBe(true)
    expect(encoded).toMatch(/^![a-zA-Z0-9\-_]+$/)

    const expected = '!' + Buffer.from('日本語', 'utf8').toString('base64url')
    expect(encoded).toBe(expected)

    const key = appendSegmentRequestKeyPart(
      ROOT_SEGMENT_REQUEST_KEY,
      'children',
      encoded
    )
    expect(key).toBe(`/${expected}`)
  })

  it('handles emoji and multi-byte Unicode in dynamic param names and parallel slots', () => {
    const dynamicPart = createSegmentRequestKeyPart([
      'カテゴリ',
      'a',
      'd',
      null,
    ])
    expect(dynamicPart).toBe(
      `$d$!${Buffer.from('カテゴリ', 'utf8').toString('base64url')}`
    )

    const slotKey = appendSegmentRequestKeyPart(
      ROOT_SEGMENT_REQUEST_KEY,
      'サイド',
      createSegmentRequestKeyPart('🚀')
    )
    expect(slotKey).toBe(
      `/@!${Buffer.from('サイド', 'utf8').toString('base64url')}/!${Buffer.from('🚀', 'utf8').toString('base64url')}`
    )
  })
})
