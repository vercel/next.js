import { resolveRoutes } from '../resolve-routes'
import type { ResolveRoutesParams } from '../types'

// Build outputs use decoded pathnames (e.g. `/тест`), while request URLs are
// percent-encoded (e.g. `/%D1%82%D0%B5%D1%81%D1%82`).
// https://github.com/vercel/next.js/issues/10084

function createReadableStream(): ReadableStream {
  return new ReadableStream({
    start(controller) {
      controller.close()
    },
  })
}

function createParams(
  pathname: string,
  pathnames: string[],
  dynamicRoutes: ResolveRoutesParams['routes']['dynamicRoutes'] = []
): ResolveRoutesParams {
  return {
    url: new URL(`https://example.com${pathname}`),
    buildId: 'BUILD_ID',
    basePath: '',
    requestBody: createReadableStream(),
    headers: new Headers(),
    pathnames,
    routes: {
      beforeMiddleware: [],
      beforeFiles: [],
      afterFiles: [],
      dynamicRoutes,
      onMatch: [],
      fallback: [],
    },
    invokeMiddleware: async () => ({}),
  }
}

const ssgRoute = {
  sourceRegex: '^[/]?/pssg/(?<nxtPslug>[^/]+?)(?:/)?$',
  destination: '/pssg/[slug]?nxtPslug=$nxtPslug',
}

describe('resolveRoutes - non-ASCII pathnames', () => {
  it('matches a percent-encoded URL to a decoded static pathname', async () => {
    const result = await resolveRoutes(
      createParams(encodeURI('/тест'), ['/тест', '/other'])
    )
    expect(result.resolvedPathname).toBe('/тест')
  })

  it('matches a percent-encoded URL to a decoded prerendered pathname', async () => {
    const result = await resolveRoutes(
      createParams(
        encodeURI('/pssg/привет'),
        ['/pssg/[slug]', '/pssg/привет'],
        [ssgRoute]
      )
    )
    expect(result.resolvedPathname).toBe('/pssg/привет')
  })

  it('still resolves other values through the dynamic route', async () => {
    const result = await resolveRoutes(
      createParams(
        encodeURI('/pssg/мир'),
        ['/pssg/[slug]', '/pssg/привет'],
        [ssgRoute]
      )
    )
    expect(result.resolvedPathname).toBe('/pssg/[slug]')
  })

  it('prefers an exact match of the raw pathname', async () => {
    const encoded = encodeURI('/тест')
    const result = await resolveRoutes(
      createParams(encoded, ['/тест', encoded])
    )
    expect(result.resolvedPathname).toBe(encoded)
  })

  it('does not decode an encoded slash into a path separator', async () => {
    const result = await resolveRoutes(createParams('/a%2Fb', ['/a/b']))
    expect(result.resolvedPathname).toBeUndefined()
  })

  it('does not decode an encoded backslash', async () => {
    const result = await resolveRoutes(createParams('/a%5Cb', ['/a\\b']))
    expect(result.resolvedPathname).toBeUndefined()
  })

  it('only decodes non-ASCII characters', async () => {
    // Encoded ASCII characters such as `%25` are left encoded, so they are
    // never decoded twice.
    expect(
      (await resolveRoutes(createParams('/%2541', ['/A']))).resolvedPathname
    ).toBeUndefined()
    expect(
      (await resolveRoutes(createParams('/%2541', ['/%41']))).resolvedPathname
    ).toBeUndefined()
    expect(
      (await resolveRoutes(createParams('/%D1%82%2541', ['/т%2541'])))
        .resolvedPathname
    ).toBe('/т%2541')
  })

  it('ignores malformed escapes', async () => {
    const result = await resolveRoutes(
      createParams('/%E0%A4%A', ['/тест', '/%E0%A4%A'])
    )
    expect(result.resolvedPathname).toBe('/%E0%A4%A')
    expect(
      (await resolveRoutes(createParams('/%E0%A4%A', ['/тест'])))
        .resolvedPathname
    ).toBeUndefined()
  })

  it('does not partially decode a pathname with a malformed escape', async () => {
    for (const pathname of ['/%D1%82/%E0%A4%A', '/%D1%82/%ZZ', '/%D1%82/%']) {
      const result = await resolveRoutes(
        createParams(pathname, [`/т${pathname.slice('/%D1%82'.length)}`])
      )
      expect(result.resolvedPathname).toBeUndefined()
    }
  })

  it('does not partially decode a pathname with invalid UTF-8', async () => {
    const result = await resolveRoutes(createParams('/%D1%82/%FF', ['/т/%FF']))
    expect(result.resolvedPathname).toBeUndefined()
  })
})
