import { matchKeyOrderOfURL } from './route-params'

describe('matchKeyOrderOfURL', () => {
  it.each([
    ['equal searches', '?a=1&b=2', '?a=1&b=2'],
    ['empty searches', '', ''],
    ['reordered keys', '?a=1&b=2', '?b=2&a=1'],
    ['a moved repeated key', '?a=1&a=2&b=3', '?b=3&a=1&a=2'],
    ['encoded values', '?q=a%20b&k%3D=%26', '?k%3D=%26&q=a%20b'],
    ['empty values', '?a=&b=', '?b=&a='],
    ['a key that prefixes another', '?a=1&ab=2', '?ab=2&a=1'],
  ])('uses the order of the URL for %s', (_, rendered, url) => {
    expect(matchKeyOrderOfURL(rendered, url)).toBe(url)
  })

  it('normalizes the search of the URL', () => {
    expect(matchKeyOrderOfURL('?flag=&q=a%20b', '?q=a+b&flag')).toBe(
      '?q=a%20b&flag='
    )
    // The values of a repeated key are grouped, as in the rendered search.
    expect(matchKeyOrderOfURL('?b=3&a=1&a=2', '?a=1&b=3&a=2')).toBe(
      '?a=1&a=2&b=3'
    )
  })

  it.each([
    ['a changed value', '?a=1&b=2', '?b=2&a=3'],
    ['values swapped between keys', '?a=1&b=2', '?a=2&b=1'],
    ['reordered values of a key', '?a=1&a=2', '?a=2&a=1'],
    ['an added key', '?a=1&b=2', '?a=1'],
    ['a removed key', '?a=1', '?a=1&b=2'],
    ['a different key', '?a=1', '?b=1'],
    ['an encoded separator', '?a=1%26b%3D2', '?b=2&a=1'],
    ['an empty and a non-empty search', '', '?a='],
    ['keys that trade prefixes', '?a=b1&ab=1', '?a=1&ab=b1'],
  ])('keeps the rendered search for %s', (_, rendered, url) => {
    expect(matchKeyOrderOfURL(rendered, url)).toBe(rendered)
  })
})
