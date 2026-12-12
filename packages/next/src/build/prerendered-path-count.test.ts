import type { PrerenderedRoute } from './static-paths/types'
import { getPrerenderedPathCount } from './prerendered-path-count'

function createRoutes(count: number, prefix: string): PrerenderedRoute[] {
  return Array.from({ length: count }, (_, index) => ({
    params: { slug: String(index) },
    pathname: `${prefix}/${index}`,
    encodedPathname: `${prefix}/${index}`,
    fallbackRouteParams: undefined,
    fallbackMode: undefined,
    fallbackRootParams: undefined,
    throwOnEmptyStaticShell: undefined,
  }))
}

describe('getPrerenderedPathCount', () => {
  it('counts the pages themselves when nothing expands', () => {
    expect(getPrerenderedPathCount(['/', '/about'])).toBe(2)
  })

  it('counts every path a single route expands into', () => {
    const staticPaths = new Map([['/blog/[slug]', createRoutes(2000, '/blog')]])

    expect(getPrerenderedPathCount(['/blog/[slug]'], staticPaths)).toBe(2001)
  })

  it('sums paths across multiple groups', () => {
    const additionalPaths = new Map([
      ['/posts/[id]', createRoutes(3, '/posts')],
    ])
    const staticPaths = new Map([
      ['/blog/[slug]', createRoutes(4, '/blog')],
      ['/docs/[slug]', createRoutes(2, '/docs')],
    ])

    expect(
      getPrerenderedPathCount(
        ['/posts/[id]', '/blog/[slug]'],
        additionalPaths,
        staticPaths
      )
    ).toBe(11)
  })

  it('ignores a route that expands into no paths', () => {
    const staticPaths = new Map([['/blog/[slug]', []]])

    expect(getPrerenderedPathCount(['/blog/[slug]'], staticPaths)).toBe(1)
  })
})
