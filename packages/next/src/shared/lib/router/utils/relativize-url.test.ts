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

  it('keeps credentials in port, protocol-relative and empty-user URLs', () => {
    expect(
      parseRelativeURL(
        'http://user:pw@example.com:8080/a',
        'http://example.com:8080/'
      )
    ).toEqual({ url: 'http://user:pw@example.com:8080/a', isRelative: false })
    expect(
      parseRelativeURL('//user:pw@example.com/x', 'http://example.com/')
    ).toEqual({ url: 'http://user:pw@example.com/x', isRelative: false })
    expect(
      parseRelativeURL('http://:pw@example.com/a', 'http://example.com/')
    ).toEqual({ url: 'http://:pw@example.com/a', isRelative: false })
  })
})
