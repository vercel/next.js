import { IncomingMessage } from 'http'
import { Socket } from 'net'
import { parse } from 'querystring'
import type { RouteHas } from '../../../../lib/load-custom-routes'
import { matchHas, parseDestination } from './prepare-destination'

describe('matchHas with a repeated query key', () => {
  const req = new IncomingMessage(new Socket())
  const hasPrivate: RouteHas[] = [
    { type: 'query', key: 'resource', value: 'private' },
  ]
  const missingPublic: RouteHas[] = [
    { type: 'query', key: 'resource', value: 'public' },
  ]

  it('tests only the last value by default', () => {
    expect(matchHas(req, { resource: ['private', 'public'] }, hasPrivate)).toBe(
      false
    )
    expect(
      matchHas(req, { resource: ['public', 'private'] }, hasPrivate)
    ).toEqual({})
  })

  it("matches `has` when any value matches in 'every-value' mode", () => {
    expect(
      matchHas(
        req,
        { resource: ['private', 'public'] },
        hasPrivate,
        [],
        'every-value'
      )
    ).toEqual({})
    expect(
      matchHas(
        req,
        { resource: ['public', 'private'] },
        hasPrivate,
        [],
        'every-value'
      )
    ).toEqual({})
    expect(
      matchHas(
        req,
        { resource: ['public', 'public'] },
        hasPrivate,
        [],
        'every-value'
      )
    ).toBe(false)
  })

  it("treats `missing` as present only when every value matches in 'every-value' mode", () => {
    expect(
      matchHas(
        req,
        { resource: ['private', 'public'] },
        [],
        missingPublic,
        'every-value'
      )
    ).toEqual({})
    expect(
      matchHas(
        req,
        { resource: ['public', 'private'] },
        [],
        missingPublic,
        'every-value'
      )
    ).toEqual({})
    expect(
      matchHas(
        req,
        { resource: ['public', 'public'] },
        [],
        missingPublic,
        'every-value'
      )
    ).toBe(false)
  })

  it('leaves single values and absent keys unchanged', () => {
    expect(
      matchHas(req, { resource: 'private' }, hasPrivate, [], 'every-value')
    ).toEqual({})
    expect(
      matchHas(req, { resource: 'public' }, hasPrivate, [], 'every-value')
    ).toBe(false)
    expect(matchHas(req, {}, hasPrivate, [], 'every-value')).toBe(false)
    expect(matchHas(req, {}, [], missingPublic, 'every-value')).toEqual({})
  })

  // A condition without a value, and one whose value also matches an empty
  // string. `@next/routing` has the same table in `resolve-routes.test.ts`.
  describe.each<RouteHas>([
    { type: 'query', key: 'skip' },
    { type: 'query', key: 'skip', value: '.*' },
  ])(
    "empty values count as absent in 'every-value' mode for %j",
    (condition) => {
      it.each([
        // query string, `has` matches, `missing` finds the key
        ['skip=', false, false],
        ['skip', false, false],
        ['skip=1', true, true],
        ['skip=&skip=', false, false],
        ['skip&skip', false, false],
        ['skip=&skip=1', true, false],
        ['skip=1&skip=', true, false],
        ['skip=1&skip=2', true, true],
      ])(
        'in `?%s`: `has` matches is %s, `missing` finds the key is %s',
        (search, hasMatches, missingFindsKey) => {
          const query = parse(search)
          expect(
            matchHas(req, query, [condition], [], 'every-value') !== false
          ).toBe(hasMatches)
          expect(
            matchHas(req, query, [], [condition], 'every-value') === false
          ).toBe(missingFindsKey)
        }
      )
    }
  )
})

describe('parseDestination', () => {
  it('should parse the destination', () => {
    const destination = '/hello/:name'
    const params = { name: 'world' }
    const query = { foo: 'bar' }

    const result = parseDestination({
      destination,
      params,
      query,
    })

    expect(result).toMatchInlineSnapshot(`
     {
       "auth": null,
       "hash": "",
       "host": null,
       "hostname": null,
       "href": "/hello/:name",
       "origin": undefined,
       "pathname": "/hello/:name",
       "port": null,
       "protocol": null,
       "query": {},
       "search": "",
       "slashes": null,
     }
    `)
  })

  it('should parse the destination with a hash', () => {
    const destination = 'https://o:foo.com/hello/:name#bar'
    const params = { name: 'world' }
    const query = { foo: 'bar' }

    const result = parseDestination({
      destination,
      params,
      query,
    })

    expect(result).toMatchInlineSnapshot(`
     {
       "auth": null,
       "hash": "#bar",
       "hostname": "o:foo.com",
       "href": "https://o:foo.com/hello/:name#bar",
       "origin": "https://o:foo.com",
       "pathname": "/hello/:name",
       "port": "",
       "protocol": "https:",
       "query": {},
       "search": "",
       "slashes": true,
     }
    `)
  })

  it('should parse the destination with a host', () => {
    const destination = 'https://o:foo.com/hello/:name?foo=:bar'
    const params = { name: 'world' }
    const query = { foo: 'bar' }

    const result = parseDestination({
      destination,
      params,
      query,
    })

    expect(result).toMatchInlineSnapshot(`
     {
       "auth": null,
       "hash": "",
       "hostname": "o:foo.com",
       "href": "https://o:foo.com/hello/:name?foo=:bar",
       "origin": "https://o:foo.com",
       "pathname": "/hello/:name",
       "port": "",
       "protocol": "https:",
       "query": {
         "foo": ":bar",
       },
       "search": "?foo=:bar",
       "slashes": true,
     }
    `)
  })
})
