import { createSegmentRequestKeyPart } from './segment-value-encoding'

const safeKeyPart = /^[A-Za-z0-9\-_@!$]+$/

describe('createSegmentRequestKeyPart', () => {
  it('keeps simple segments as is', () => {
    expect(createSegmentRequestKeyPart('blog')).toBe('blog')
    expect(createSegmentRequestKeyPart('a-b_c@1')).toBe('a-b_c@1')
  })

  it('keeps the existing encoding for Latin-1 segments', () => {
    expect(createSegmentRequestKeyPart('(group)')).toBe('!KGdyb3VwKQ')
    expect(createSegmentRequestKeyPart('a b')).toBe('!YSBi')
    expect(createSegmentRequestKeyPart('é')).toBe('!6Q')
    expect(createSegmentRequestKeyPart('a/b+c')).toBe('!YS9iK2M')
  })

  it('encodes segments with non-Latin-1 characters', () => {
    for (const segment of ['тест', 'приложение-блог', '日本語', '😀', 'a€']) {
      const keyPart = createSegmentRequestKeyPart(segment)
      expect(keyPart).toMatch(safeKeyPart)
      // Deterministic
      expect(createSegmentRequestKeyPart(segment)).toBe(keyPart)
    }
  })

  it('does not collide with the Latin-1 encoding of the same bytes', () => {
    // 'п' is D0 BF in UTF-8, which are the Latin-1 characters 'Ð¿'.
    expect(createSegmentRequestKeyPart('п')).not.toBe(
      createSegmentRequestKeyPart('\u00d0\u00bf')
    )
    const segments = ['п', '\u00d0\u00bf', 'тест', 'Ñ\u0082ÐµÑ\u0081Ñ\u0082']
    const keyParts = new Set(segments.map(createSegmentRequestKeyPart))
    expect(keyParts.size).toBe(segments.length)
  })

  it('does not collide for unpaired surrogates', () => {
    const segments = [
      '\ufffd',
      '\ud800',
      '\udc00',
      '\udc00\ud800',
      'a\ud800',
      'a\ufffd',
      '\ud83d\ude00',
    ]
    const keyParts = segments.map(createSegmentRequestKeyPart)
    for (const keyPart of keyParts) {
      expect(keyPart).toMatch(safeKeyPart)
    }
    expect(new Set(keyParts).size).toBe(segments.length)
  })

  it('encodes dynamic segments with non-Latin-1 param names', () => {
    const keyPart = createSegmentRequestKeyPart(['слаг', 'привет', 'd', null])
    expect(keyPart.startsWith('$d$')).toBe(true)
    expect(keyPart).toMatch(safeKeyPart)
  })
})
