import { getRelativeURL, parseRelativeURL } from './relativize-url'

describe('parseRelativeURL', () => {
  it('makes a same-origin URL relative', () => {
    expect(
      parseRelativeURL('http://example.com/a?b=1#c', 'http://example.com/')
    ).toEqual({ url: '/a?b=1#c', isRelative: true })
  })

  it('keeps a URL on another origin absolute', () => {
    expect(
      parseRelativeURL('http://other.com/a', 'http://example.com/')
    ).toEqual({ url: 'http://other.com/a', isRelative: false })
  })

  it('keeps a same-origin URL with credentials absolute and intact', () => {
    expect(
      parseRelativeURL(
        'http://user:pw@example.com/a?b=1',
        'http://example.com/'
      )
    ).toEqual({ url: 'http://user:pw@example.com/a?b=1', isRelative: false })
    expect(
      getRelativeURL('http://user@example.com/a', 'http://example.com/')
    ).toBe('http://user@example.com/a')
  })
})
