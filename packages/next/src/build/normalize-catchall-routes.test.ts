import {
  findIncompatibleParallelRouteSlots,
  normalizeCatchAllRoutes,
} from './normalize-catchall-routes'

describe('normalizeCatchallRoutes', () => {
  it('should not add the catch-all to the interception route', () => {
    const appPaths = {
      '/': ['/page'],
      '/[...slug]': ['/[...slug]/page'],
      '/things/[...ids]': ['/things/[...ids]/page'],
      '/(.)things/[...ids]': ['/@modal/(.)things/[...ids]/page'],
    }

    const initialAppPaths = JSON.parse(JSON.stringify(appPaths))

    // normalize appPaths against catchAlls
    normalizeCatchAllRoutes(appPaths)

    // ensure values are correct after normalizing
    expect(appPaths).toMatchObject(initialAppPaths)
  })

  it('should add the catch-all route to all matched paths when nested', () => {
    const appPaths = {
      '/parallel-nested-catchall': ['/parallel-nested-catchall/page'],
      '/parallel-nested-catchall/[...catchAll]': [
        '/parallel-nested-catchall/[...catchAll]/page',
        '/parallel-nested-catchall/@slot/[...catchAll]/page',
      ],
      '/parallel-nested-catchall/bar': ['/parallel-nested-catchall/bar/page'],
      '/parallel-nested-catchall/foo': [
        '/parallel-nested-catchall/foo/page',
        '/parallel-nested-catchall/@slot/foo/page',
      ],
      '/parallel-nested-catchall/foo/[id]': [
        '/parallel-nested-catchall/foo/[id]/page',
      ],
      '/parallel-nested-catchall/foo/[...catchAll]': [
        '/parallel-nested-catchall/@slot/foo/[...catchAll]/page',
      ],
    }

    // normalize appPaths against catchAlls
    normalizeCatchAllRoutes(appPaths)

    // ensure values are correct after normalizing
    expect(appPaths).toMatchObject({
      '/parallel-nested-catchall': ['/parallel-nested-catchall/page'],
      '/parallel-nested-catchall/[...catchAll]': [
        '/parallel-nested-catchall/[...catchAll]/page',
        '/parallel-nested-catchall/@slot/[...catchAll]/page',
      ],
      '/parallel-nested-catchall/bar': [
        '/parallel-nested-catchall/bar/page',
        '/parallel-nested-catchall/@slot/[...catchAll]/page', // inserted
      ],
      '/parallel-nested-catchall/foo': [
        '/parallel-nested-catchall/foo/page',
        '/parallel-nested-catchall/@slot/foo/page',
      ],
      '/parallel-nested-catchall/foo/[id]': [
        '/parallel-nested-catchall/foo/[id]/page',
        '/parallel-nested-catchall/@slot/foo/[...catchAll]/page', // inserted
      ],
      '/parallel-nested-catchall/foo/[...catchAll]': [
        '/parallel-nested-catchall/@slot/foo/[...catchAll]/page',
        '/parallel-nested-catchall/[...catchAll]/page', // inserted
      ],
    })
  })

  it('should add the catch-all route to all matched paths at the root', () => {
    const appPaths = {
      '/': ['/page'],
      '/[...catchAll]': ['/[...catchAll]/page', '/@slot/[...catchAll]/page'],
      '/bar': ['/bar/page'],
      '/foo': ['/foo/page', '/@slot/foo/page'],
      '/foo/[id]': ['/foo/[id]/page'],
      '/foo/[...catchAll]': ['/@slot/foo/[...catchAll]/page'],
    }

    // normalize appPaths against catchAlls
    normalizeCatchAllRoutes(appPaths)

    // ensure values are correct after normalizing
    expect(appPaths).toMatchObject({
      '/': ['/page'],
      '/[...catchAll]': ['/[...catchAll]/page', '/@slot/[...catchAll]/page'],
      '/bar': [
        '/bar/page',
        '/@slot/[...catchAll]/page', // inserted
      ],
      '/foo': ['/foo/page', '/@slot/foo/page'],
      '/foo/[id]': [
        '/foo/[id]/page',
        '/@slot/foo/[...catchAll]/page', // inserted
      ],
      '/foo/[...catchAll]': [
        '/@slot/foo/[...catchAll]/page',
        '/[...catchAll]/page', //inserted
      ],
    })
  })

  // TODO-APP: Enable this test once support for optional catch-all slots is added.
  it.skip('should only match optional catch-all paths to the "index" of a segment', () => {
    const appPaths = {
      '/': ['/page'],
      '/[[...catchAll]]': ['/@slot/[[...catchAll]]/page'],
      '/foo': ['/foo/page'],
      '/foo/[[...catchAll]]': ['/foo/@slot/[[...catchAll]]/page'],
    }

    // normalize appPaths against catchAlls
    normalizeCatchAllRoutes(appPaths)

    // ensure values are correct after normalizing
    expect(appPaths).toMatchObject({
      '/': [
        '/page',
        '/@slot/[[...catchAll]]/page', // inserted
      ],
      '/[[...catchAll]]': ['/@slot/[[...catchAll]]/page'],
      '/foo': ['/foo/page', '/@slot/[[...catchAll]]/page'],
      '/foo/[[...catchAll]]': ['/foo/@slot/[[...catchAll]]/page'],
    })
  })

  it('should not add the catch-all route to segments that have a more specific default', () => {
    const appPaths = {
      '/': ['/page'],
      '/[[...catchAll]]': ['/[[...catchAll]]/page'],
      '/nested/[foo]/[bar]/default': [
        '/nested/[foo]/[bar]/default',
        '/nested/[foo]/[bar]/@slot/default',
      ],
      '/nested/[foo]/[bar]': ['/nested/[foo]/[bar]/@slot/page'],
      '/nested/[foo]/[bar]/[baz]/default': [
        '/nested/[foo]/[bar]/@slot/[baz]/default',
        '/[[...catchAll]]/page',
      ],
      '/nested/[foo]/[bar]/[baz]': ['/nested/[foo]/[bar]/@slot/[baz]/page'],
    }

    const initialAppPaths = JSON.parse(JSON.stringify(appPaths))

    // normalize appPaths against catchAlls
    normalizeCatchAllRoutes(appPaths)

    // ensure values are correct after normalizing
    expect(appPaths).toMatchObject(initialAppPaths)
  })

  it('should not add the catch-all route to segments that have a more specific [dynamicRoute]', () => {
    const appPaths = {
      '/': ['/page'],
      '/[[...catchAll]]': ['/[[...catchAll]]/page'],
      '/nested/[foo]/[bar]/default': [
        '/nested/[foo]/[bar]/default',
        '/nested/[foo]/[bar]/@slot0/default',
        '/nested/[foo]/[bar]/@slot2/default',
      ],
      '/nested/[foo]/[bar]': [
        '/nested/[foo]/[bar]/@slot0/page',
        '/nested/[foo]/[bar]/@slot1/page',
      ],
      '/nested/[foo]/[bar]/[baz]': [
        '/nested/[foo]/[bar]/@slot0/[baz]/page',
        '/nested/[foo]/[bar]/@slot1/[baz]/page',
      ],
      '/[locale]/nested/[foo]/[bar]/[baz]/[qux]': [
        '/[locale]/nested/[foo]/[bar]/@slot1/[baz]/[qux]/page',
      ],
    }

    const initialAppPaths = JSON.parse(JSON.stringify(appPaths))

    // normalize appPaths against catchAlls
    normalizeCatchAllRoutes(appPaths)

    // ensure values are correct after normalizing
    expect(appPaths).toMatchObject(initialAppPaths)
  })

  it('should not add the catch-all route to non-catchall segments that are more specific', () => {
    const appPaths = {
      '/': ['/page'],
      '/[locale]/[[...catchAll]]': ['/[locale]/[[...catchAll]]/page'],
      '/[locale]/nested/default': [
        '/[locale]/nested/default',
        '/[locale]/nested/@slot0/default',
        '/[locale]/nested/@slot1/default',
      ],
      '/[locale]/nested': ['/[locale]/nested/page'],
      '/[locale]/nested/bar': ['/[locale]/nested/@slot0/bar/page'],
      '/[locale]/nested/foo': ['/[locale]/nested/@slot0/foo/page'],
      '/[locale]/nested/baz': ['/[locale]/nested/@slot1/baz/page'],
    }

    const initialAppPaths = JSON.parse(JSON.stringify(appPaths))

    // normalize appPaths against catchAlls
    normalizeCatchAllRoutes(appPaths)

    // ensure values are correct after normalizing
    expect(appPaths).toMatchObject(initialAppPaths)
  })

  it('should not add the catch-all route to a path that has a @children slot', async () => {
    const appPaths = {
      '/': ['/@children/page', '/@slot/page'],
      '/[...slug]': ['/[...slug]/page'],
      '/nested': ['/nested/@children/page'],
    }

    const initialAppPaths = JSON.parse(JSON.stringify(appPaths))

    // normalize appPaths against catchAlls
    normalizeCatchAllRoutes(appPaths)

    // ensure values are correct after normalizing
    expect(appPaths).toMatchObject(initialAppPaths)
  })

  describe('strictRouteMatching pruning', () => {
    it('does not report pages when strict route matching is disabled', () => {
      const appPaths = {
        '/[...slug]': ['/[...slug]/page'],
        '/foo': ['/@first/foo/page'],
        '/bar': ['/@second/bar/page'],
      }

      const { unmatchedAppPages } = normalizeCatchAllRoutes(appPaths)

      expect(unmatchedAppPages).toEqual([])
    })

    it('does not require an implicit children slot with no routes', () => {
      const appPaths = {
        '/[...slug]': ['/@catchall/[...slug]/page'],
        '/foo': ['/@specific/foo/page'],
      }

      normalizeCatchAllRoutes(appPaths, { strictRouteMatching: true })

      expect(appPaths).toEqual({
        '/foo': ['/@specific/foo/page', '/@catchall/[...slug]/page'],
      })
    })

    it('keeps a named-only matcher when every declared slot matches', () => {
      const appPaths = {
        '/[...slug]': ['/@left/[...slug]/page', '/@right/[...slug]/page'],
      }
      const expected = structuredClone(appPaths)

      normalizeCatchAllRoutes(appPaths, { strictRouteMatching: true })

      expect(appPaths).toEqual(expected)
    })

    it('does not infer children from built-in routes', () => {
      const appPaths = {
        '/_not-found': ['/built-in/global-not-found'],
        '/_global-error': ['/built-in/app-error'],
        '/[case]': ['/@slot/[case]/page'],
      }
      const expected = structuredClone(appPaths)

      normalizeCatchAllRoutes(appPaths, {
        strictRouteMatching: true,
        defaultAppPaths: [
          '/_not-found/page',
          '/_global-error/page',
          '/@slot/default',
        ],
      })

      expect(appPaths).toEqual(expected)
    })

    it('does not apply page completeness to route handlers', () => {
      const appPaths = {
        '/': ['/page', '/@slot/page'],
        '/icon.png': ['/@slot/icon/route'],
      }
      const expected = structuredClone(appPaths)

      normalizeCatchAllRoutes(appPaths, { strictRouteMatching: true })

      expect(appPaths).toEqual(expected)
    })

    it('prunes only the incomplete catch-all matcher', () => {
      const appPaths = {
        '/foo': ['/foo/page'],
        '/bar': ['/bar/page'],
        '/[...parts]': ['/@slot/[...parts]/page'],
      }

      normalizeCatchAllRoutes(appPaths, { strictRouteMatching: true })

      expect(appPaths).toEqual({
        '/foo': ['/foo/page', '/@slot/[...parts]/page'],
        '/bar': ['/bar/page', '/@slot/[...parts]/page'],
      })
    })

    it('prunes a children catch-all when a named slot is missing', () => {
      const appPaths = {
        '/[...slug]': ['/[...slug]/page'],
        '/foo': ['/@first/foo/page'],
        '/bar': ['/@second/bar/page'],
      }

      const { unmatchedAppPages } = normalizeCatchAllRoutes(appPaths, {
        strictRouteMatching: true,
      })

      expect(appPaths).toEqual({})
      expect(unmatchedAppPages).toEqual([
        '/@first/foo/page',
        '/@second/bar/page',
        '/[...slug]/page',
      ])
    })

    it('prunes an optional children catch-all when a named slot is missing', () => {
      const appPaths = {
        '/[[...slug]]': ['/[[...slug]]/page'],
        '/specific': ['/specific/page', '/@slot/specific/page'],
      }

      const { unmatchedAppPages } = normalizeCatchAllRoutes(appPaths, {
        strictRouteMatching: true,
      })

      expect(appPaths).toEqual({
        '/specific': ['/specific/page', '/@slot/specific/page'],
      })
      expect(unmatchedAppPages).toEqual(['/[[...slug]]/page'])
    })

    it('prunes a catch-all with an incomplete nested parallel route', () => {
      const appPaths = {
        '/nested/[...slug]': [
          '/nested/[...slug]/page',
          '/nested/@outer/[...slug]/page',
        ],
        '/nested/specific': [
          '/nested/specific/page',
          '/nested/@outer/specific/page',
          '/nested/@outer/@inner/specific/page',
        ],
      }

      normalizeCatchAllRoutes(appPaths, { strictRouteMatching: true })

      expect(appPaths).toEqual({
        '/nested/specific': [
          '/nested/specific/page',
          '/nested/@outer/specific/page',
          '/nested/@outer/@inner/specific/page',
        ],
      })
    })

    it('prunes an incomplete catch-all through a route group', () => {
      const appPaths = {
        '/grouped/[...slug]': ['/(pruning-group)/grouped/[...slug]/page'],
        '/grouped/specific': [
          '/(pruning-group)/grouped/specific/page',
          '/(pruning-group)/grouped/@slot/specific/page',
        ],
      }

      normalizeCatchAllRoutes(appPaths, { strictRouteMatching: true })

      expect(appPaths).toEqual({
        '/grouped/specific': [
          '/(pruning-group)/grouped/specific/page',
          '/(pruning-group)/grouped/@slot/specific/page',
        ],
      })
    })

    it('keeps a catch-all matcher when every slot has catch-all coverage', () => {
      const appPaths = {
        '/[...slug]': ['/[...slug]/page', '/@slot/[...slug]/page'],
        '/specific': ['/specific/page', '/@slot/specific/page'],
      }
      const expected = structuredClone(appPaths)

      normalizeCatchAllRoutes(appPaths, { strictRouteMatching: true })

      expect(appPaths).toEqual(expected)
    })

    it('keeps catch-all routes when missing siblings have defaults', () => {
      const appPaths = {
        '/[...slug]': ['/[...slug]/page'],
        '/specific': ['/@slot/specific/page'],
      }

      normalizeCatchAllRoutes(appPaths, {
        strictRouteMatching: true,
        defaultAppPaths: ['/default', '/@slot/default'],
      })

      expect(appPaths).toEqual({
        '/[...slug]': ['/[...slug]/page'],
        '/specific': ['/@slot/specific/page', '/[...slug]/page'],
      })
    })

    it('prunes a static matcher when a real children slot is unmatched', () => {
      const appPaths = {
        '/': ['/page'],
        '/details': ['/@panel/details/page'],
      }

      normalizeCatchAllRoutes(appPaths, {
        strictRouteMatching: true,
        defaultAppPaths: ['/@panel/default'],
      })

      expect(appPaths).toEqual({
        '/': ['/page'],
      })
    })

    it('keeps a static matcher when every declared slot matches', () => {
      const appPaths = {
        '/foo': ['/@first/foo/page', '/@second/foo/page'],
      }
      const expected = structuredClone(appPaths)

      normalizeCatchAllRoutes(appPaths, { strictRouteMatching: true })

      expect(appPaths).toEqual(expected)
    })

    it('prunes static matchers with incompatible named slots', () => {
      const appPaths = {
        '/foo': ['/@first/foo/page'],
        '/bar': ['/@second/bar/page'],
      }

      normalizeCatchAllRoutes(appPaths, { strictRouteMatching: true })

      expect(appPaths).toEqual({})
    })

    it('keeps an interception catch-all when host slots are retained', () => {
      const appPaths = {
        '/': ['/@content/page', '/@secondary/page'],
        '/photo/[...slug]': ['/@modal/(.)photo/[...slug]/page'],
      }
      const expected = structuredClone(appPaths)

      normalizeCatchAllRoutes(appPaths, {
        strictRouteMatching: true,
        defaultAppPaths: ['/@modal/default'],
      })

      expect(appPaths).toEqual(expected)
    })

    it('keeps real children and named slots at an interception host', () => {
      const appPaths = {
        '/': ['/page', '/@sidebar/page'],
        '/photo/[...slug]': ['/@modal/(.)photo/[...slug]/page'],
      }
      const expected = structuredClone(appPaths)

      normalizeCatchAllRoutes(appPaths, {
        strictRouteMatching: true,
        defaultAppPaths: ['/@modal/default'],
      })

      expect(appPaths).toEqual(expected)
    })

    it('keeps named slots when children contains the interception catch-all', () => {
      const appPaths = {
        '/': ['/page', '/@sidebar/page'],
        '/photo/[...slug]': ['/(.)photo/[...slug]/page'],
      }
      const expected = structuredClone(appPaths)

      normalizeCatchAllRoutes(appPaths, { strictRouteMatching: true })

      expect(appPaths).toEqual(expected)
    })

    it('keeps slots owned by the immediate interception host through a route group', () => {
      const appPaths = {
        '/': ['/(host)/@modal/page', '/(host)/@modal/@sidebar/page'],
        '/photo/[...slug]': ['/(host)/@modal/(.)photo/[...slug]/page'],
      }
      const expected = structuredClone(appPaths)

      normalizeCatchAllRoutes(appPaths, { strictRouteMatching: true })

      expect(appPaths).toEqual(expected)
    })

    it('keeps an optional interception catch-all when host slots are retained', () => {
      const appPaths = {
        '/': ['/page', '/@sidebar/page'],
        '/photo/[[...slug]]': ['/@modal/(.)photo/[[...slug]]/page'],
      }
      const expected = structuredClone(appPaths)

      normalizeCatchAllRoutes(appPaths, {
        strictRouteMatching: true,
        defaultAppPaths: ['/@modal/default'],
      })

      expect(appPaths).toEqual(expected)
    })

    it('prunes every incomplete matcher inside an interception subtree', () => {
      const appPaths = {
        '/photo/[...slug]': ['/@modal/(.)photo/@catchall/[...slug]/page'],
        '/photo/specific': ['/@modal/(.)photo/@specific/specific/page'],
      }

      const { unmatchedAppPages } = normalizeCatchAllRoutes(appPaths, {
        strictRouteMatching: true,
      })

      expect(appPaths).toEqual({})
      expect(unmatchedAppPages).toEqual([
        '/@modal/(.)photo/@catchall/[...slug]/page',
        '/@modal/(.)photo/@specific/specific/page',
      ])
    })

    it('does not report a catch-all page used by more specific matchers', () => {
      const appPaths = {
        '/foo': ['/foo/page'],
        '/bar': ['/bar/page'],
        '/[...parts]': ['/@slot/[...parts]/page'],
      }

      const { unmatchedAppPages } = normalizeCatchAllRoutes(appPaths, {
        strictRouteMatching: true,
      })

      expect(unmatchedAppPages).toEqual([])
    })

    it('does not attach a grouped slot catch-all to a sibling route group page', () => {
      const appPaths = {
        '/': ['/(feed)/page'],
        '/photo/[id]': ['/(feed)/photo/[id]/page'],
        '/[...catchAll]': ['/(feed)/@modal/[...catchAll]/page'],
        '/about': ['/(other)/about/page'],
      }

      const { unmatchedAppPages, incompatibleParallelRouteSlots } =
        normalizeCatchAllRoutes(appPaths, {
          strictRouteMatching: true,
          defaultAppPaths: ['/(feed)/@modal/default'],
        })

      expect(appPaths).toEqual({
        '/': ['/(feed)/page'],
        '/photo/[id]': [
          '/(feed)/photo/[id]/page',
          '/(feed)/@modal/[...catchAll]/page',
        ],
        '/about': ['/(other)/about/page'],
      })
      expect(unmatchedAppPages).toEqual([])
      expect(incompatibleParallelRouteSlots).toEqual([])
    })

    it('does not attach a grouped slot catch-all to a sibling route group even when the group has a default', () => {
      const strictAppPaths = {
        '/': ['/(feed)/page'],
        '/photo/[id]': ['/(feed)/photo/[id]/page'],
        '/[...catchAll]': ['/(feed)/@modal/[...catchAll]/page'],
        '/about': ['/(other)/about/page'],
      }

      const { unmatchedAppPages, incompatibleParallelRouteSlots } =
        normalizeCatchAllRoutes(strictAppPaths, {
          strictRouteMatching: true,
          defaultAppPaths: ['/(feed)/default', '/(feed)/@modal/default'],
        })

      expect(strictAppPaths['/about']).toEqual(['/(other)/about/page'])
      expect(strictAppPaths['/photo/[id]']).toEqual([
        '/(feed)/photo/[id]/page',
        '/(feed)/@modal/[...catchAll]/page',
      ])
      expect(strictAppPaths['/[...catchAll]']).toEqual([
        '/(feed)/@modal/[...catchAll]/page',
      ])
      expect(unmatchedAppPages).toEqual([])
      expect(incompatibleParallelRouteSlots).toEqual([])

      const looseAppPaths = {
        '/': ['/(feed)/page'],
        '/photo/[id]': ['/(feed)/photo/[id]/page'],
        '/[...catchAll]': ['/(feed)/@modal/[...catchAll]/page'],
        '/about': ['/(other)/about/page'],
      }

      normalizeCatchAllRoutes(looseAppPaths)

      expect(looseAppPaths['/about']).toEqual(['/(other)/about/page'])
      expect(looseAppPaths['/photo/[id]']).toEqual([
        '/(feed)/photo/[id]/page',
        '/(feed)/@modal/[...catchAll]/page',
      ])
    })

    it('does not attach a grouped slot catch-all to an ungrouped top-level page', () => {
      const appPaths = {
        '/': ['/(main)/page', '/(main)/@breadcrumb/page'],
        '/dashboard': ['/(main)/dashboard/page'],
        '/[...all]': ['/(main)/@breadcrumb/[...all]/page'],
        '/login': ['/login/page'],
      }

      const { unmatchedAppPages, incompatibleParallelRouteSlots } =
        normalizeCatchAllRoutes(appPaths, {
          strictRouteMatching: true,
          defaultAppPaths: ['/(main)/@breadcrumb/default'],
        })

      expect(appPaths).toEqual({
        '/': ['/(main)/page', '/(main)/@breadcrumb/page'],
        '/dashboard': [
          '/(main)/dashboard/page',
          '/(main)/@breadcrumb/[...all]/page',
        ],
        '/login': ['/login/page'],
      })
      expect(unmatchedAppPages).toEqual([])
      expect(incompatibleParallelRouteSlots).toEqual([])
    })

    it('attaches ancestor and root slot catch-alls to nested groups without leaking across sibling groups', () => {
      const appPaths = {
        '/': ['/(feed)/page'],
        '/items': ['/(feed)/(nested)/items/page'],
        '/about': ['/(other)/about/page'],
        '/[...nav]': ['/@nav/[...nav]/page'],
        '/[...modal]': ['/(feed)/@modal/[...modal]/page'],
      }

      const { unmatchedAppPages, incompatibleParallelRouteSlots } =
        normalizeCatchAllRoutes(appPaths, {
          strictRouteMatching: true,
          defaultAppPaths: ['/@nav/default', '/(feed)/@modal/default'],
        })

      expect(appPaths).toEqual({
        '/': ['/(feed)/page'],
        '/items': [
          '/(feed)/(nested)/items/page',
          '/(feed)/@modal/[...modal]/page',
          '/@nav/[...nav]/page',
        ],
        '/about': ['/(other)/about/page', '/@nav/[...nav]/page'],
      })
      expect(unmatchedAppPages).toEqual([])
      expect(incompatibleParallelRouteSlots).toEqual([])
    })

    it('does not attach a page slot catch-all to route handlers', () => {
      const appPaths = {
        '/': ['/page'],
        '/foo': ['/foo/page'],
        '/api/ping': ['/api/ping/route'],
        '/[...slug]': ['/@slot/[...slug]/page'],
      }

      const { unmatchedAppPages, incompatibleParallelRouteSlots } =
        normalizeCatchAllRoutes(appPaths, {
          strictRouteMatching: true,
          defaultAppPaths: ['/@slot/default'],
        })

      expect(appPaths).toEqual({
        '/': ['/page'],
        '/foo': ['/foo/page', '/@slot/[...slug]/page'],
        '/api/ping': ['/api/ping/route'],
      })
      expect(unmatchedAppPages).toEqual([])
      expect(incompatibleParallelRouteSlots).toEqual([])
    })

    it('keeps a sibling-group or root catch-all page sharing the same param name as an unrenderable grouped slot catch-all', () => {
      const siblingGroupAppPaths = {
        '/': ['/(feed)/page'],
        '/photo/[id]': ['/(feed)/photo/[id]/page'],
        '/[...slug]': [
          '/(feed)/@modal/[...slug]/page',
          '/(docs)/[...slug]/page',
          '/@nav/[...slug]/page',
        ],
      }

      const siblingResult = normalizeCatchAllRoutes(siblingGroupAppPaths, {
        strictRouteMatching: true,
        defaultAppPaths: ['/(feed)/@modal/default', '/@nav/default'],
      })

      expect(siblingGroupAppPaths).toEqual({
        '/': ['/(feed)/page'],
        '/photo/[id]': [
          '/(feed)/photo/[id]/page',
          '/(feed)/@modal/[...slug]/page',
          '/@nav/[...slug]/page',
        ],
        '/[...slug]': ['/(docs)/[...slug]/page', '/@nav/[...slug]/page'],
      })
      expect(siblingResult.unmatchedAppPages).toEqual([])
      expect(siblingResult.incompatibleParallelRouteSlots).toEqual([])

      const rootCatchAllAppPaths = {
        '/': ['/(feed)/page'],
        '/photo/[id]': ['/(feed)/photo/[id]/page'],
        '/[...slug]': ['/(feed)/@modal/[...slug]/page', '/[...slug]/page'],
      }

      const rootResult = normalizeCatchAllRoutes(rootCatchAllAppPaths, {
        strictRouteMatching: true,
        defaultAppPaths: ['/(feed)/@modal/default'],
      })

      expect(rootCatchAllAppPaths).toEqual({
        '/': ['/(feed)/page'],
        '/photo/[id]': [
          '/(feed)/photo/[id]/page',
          '/(feed)/@modal/[...slug]/page',
        ],
        '/[...slug]': ['/[...slug]/page'],
      })
      expect(rootResult.unmatchedAppPages).toEqual([])
      expect(rootResult.incompatibleParallelRouteSlots).toEqual([])
    })

    it('still prunes an entire catch-all route when an incomplete nested slot shares the same tree even with an outer default', () => {
      const appPaths = {
        '/nested/[...slug]': [
          '/nested/[...slug]/page',
          '/nested/@outer/[...slug]/page',
        ],
        '/nested/specific': [
          '/nested/specific/page',
          '/nested/@outer/specific/page',
          '/nested/@outer/@inner/specific/page',
        ],
      }

      const { unmatchedAppPages, incompatibleParallelRouteSlots } =
        normalizeCatchAllRoutes(appPaths, {
          strictRouteMatching: true,
          defaultAppPaths: ['/nested/@outer/default'],
        })

      expect(appPaths).toEqual({
        '/nested/specific': [
          '/nested/specific/page',
          '/nested/@outer/specific/page',
          '/nested/@outer/@inner/specific/page',
        ],
      })
      expect(unmatchedAppPages).toEqual([
        '/nested/@outer/[...slug]/page',
        '/nested/[...slug]/page',
      ])
      expect(incompatibleParallelRouteSlots).toEqual([])
    })

    it('sorts catch-alls by normalized URL specificity rather than route-group depth and stays order-independent', () => {
      const wrappedGroupAppPaths = {
        '/blog/post': ['/blog/post/page'],
        '/[...slug]': ['/@modal/(clear)/(v2)/[...slug]/page'],
        '/blog/[...slug]': ['/@modal/blog/[...slug]/page'],
      }

      normalizeCatchAllRoutes(wrappedGroupAppPaths, {
        strictRouteMatching: true,
        defaultAppPaths: ['/@modal/default', '/default'],
      })

      expect(wrappedGroupAppPaths['/blog/post']).toEqual([
        '/blog/post/page',
        '/@modal/blog/[...slug]/page',
      ])

      const orderA = {
        '/blog/post': ['/blog/post/page'],
        '/[...slug]': ['/@modal/(clear)/[...slug]/page'],
        '/blog/[...slug]': ['/@modal/blog/[...slug]/page'],
      }
      const orderB = {
        '/blog/post': ['/blog/post/page'],
        '/blog/[...slug]': ['/@modal/blog/[...slug]/page'],
        '/[...slug]': ['/@modal/(clear)/[...slug]/page'],
      }

      normalizeCatchAllRoutes(orderA, {
        strictRouteMatching: true,
        defaultAppPaths: ['/@modal/default', '/default'],
      })
      normalizeCatchAllRoutes(orderB, {
        strictRouteMatching: true,
        defaultAppPaths: ['/@modal/default', '/default'],
      })

      expect(orderA['/blog/post']).toEqual([
        '/blog/post/page',
        '/@modal/blog/[...slug]/page',
      ])
      expect(orderB['/blog/post']).toEqual(orderA['/blog/post'])

      const deeperRenderableAppPaths = {
        '/': ['/(a)/(nested)/page'],
        '/blog/post': ['/@sidebar/blog/post/page'],
        '/[...slug]': ['/(a)/(nested)/@modal/[...slug]/page'],
        '/blog/[...slug]': ['/blog/@drawer/[...slug]/page'],
      }

      const { unmatchedAppPages, incompatibleParallelRouteSlots } =
        normalizeCatchAllRoutes(deeperRenderableAppPaths, {
          strictRouteMatching: true,
          defaultAppPaths: [
            '/@sidebar/default',
            '/(a)/(nested)/@modal/default',
            '/blog/default',
            '/blog/@drawer/default',
          ],
        })

      expect(deeperRenderableAppPaths['/blog/post']).toEqual([
        '/@sidebar/blog/post/page',
        '/blog/@drawer/[...slug]/page',
      ])
      expect(unmatchedAppPages).toEqual(['/(a)/(nested)/@modal/[...slug]/page'])
      expect(incompatibleParallelRouteSlots).toEqual([])
    })

    it('attaches a root slot catch-all when a nested layout reuses the same slot name', () => {
      const appPaths = {
        '/dash/settings': ['/dash/settings/page', '/dash/@modal/settings/page'],
        '/[...all]': ['/@modal/[...all]/page'],
      }

      const { unmatchedAppPages, incompatibleParallelRouteSlots } =
        normalizeCatchAllRoutes(appPaths, {
          strictRouteMatching: true,
        })

      expect(appPaths).toEqual({
        '/dash/settings': [
          '/dash/settings/page',
          '/dash/@modal/settings/page',
          '/@modal/[...all]/page',
        ],
      })
      expect(unmatchedAppPages).toEqual([])
      expect(incompatibleParallelRouteSlots).toEqual([])
    })
  })

  describe('incompatible parallel route slots', () => {
    it('reports incompatible static matchers and still prunes them', () => {
      const appPaths = {
        '/foo': ['/@left/foo/page'],
        '/bar': ['/@right/bar/page'],
      }

      const { incompatibleParallelRouteSlots } = normalizeCatchAllRoutes(
        appPaths,
        { strictRouteMatching: true }
      )

      expect(incompatibleParallelRouteSlots).toEqual([
        {
          layoutPath: '/',
          route: '/bar',
          missingSlots: ['@left'],
        },
        {
          layoutPath: '/',
          route: '/foo',
          missingSlots: ['@right'],
        },
      ])
      expect(appPaths).toEqual({})
    })

    it('does not report a broad catch-all matcher that can be pruned', () => {
      const appPaths = {
        '/foo': ['/foo/page'],
        '/[...parts]': ['/@slot/[...parts]/page'],
      }

      const { incompatibleParallelRouteSlots } = normalizeCatchAllRoutes(
        appPaths,
        { strictRouteMatching: true }
      )

      expect(incompatibleParallelRouteSlots).toEqual([])
      expect(appPaths).toEqual({
        '/foo': ['/foo/page', '/@slot/[...parts]/page'],
      })
    })

    it('reports static pages in sibling slots that cannot render together', () => {
      const incompatibleRoutes = findIncompatibleParallelRouteSlots({
        '/foo': ['/@left/foo/page'],
        '/bar': ['/@right/bar/page'],
      })

      expect(incompatibleRoutes).toEqual([
        {
          layoutPath: '/',
          route: '/bar',
          missingSlots: ['@left'],
        },
        {
          layoutPath: '/',
          route: '/foo',
          missingSlots: ['@right'],
        },
      ])
    })

    it('reports an incompatible children route at the nested owner', () => {
      const incompatibleRoutes = findIncompatibleParallelRouteSlots({
        '/dashboard/foo': ['/dashboard/foo/page'],
        '/dashboard/bar': ['/dashboard/@panel/bar/page'],
      })

      expect(incompatibleRoutes).toEqual([
        {
          layoutPath: '/dashboard',
          route: '/dashboard/bar',
          missingSlots: ['children'],
        },
        {
          layoutPath: '/dashboard',
          route: '/dashboard/foo',
          missingSlots: ['@panel'],
        },
      ])
    })

    it('accepts explicit defaults for the missing sibling slots', () => {
      const incompatibleRoutes = findIncompatibleParallelRouteSlots(
        {
          '/foo': ['/@left/foo/page'],
          '/bar': ['/@right/bar/page'],
        },
        ['/@left/default', '/@right/default']
      )

      expect(incompatibleRoutes).toEqual([])
    })

    it('does not infer children from framework-owned defaults', () => {
      const incompatibleRoutes = findIncompatibleParallelRouteSlots(
        {
          '/foo': ['/@left/foo/page'],
          '/bar': ['/@right/bar/page'],
          '/_not-found': ['/next/dist/builtin/global-not-found/page'],
        },
        ['/_global-error/page']
      )

      expect(incompatibleRoutes).toEqual([
        {
          layoutPath: '/',
          route: '/bar',
          missingSlots: ['@left'],
        },
        {
          layoutPath: '/',
          route: '/foo',
          missingSlots: ['@right'],
        },
      ])
    })

    it('does not apply ordinary matching requirements to interception routes', () => {
      const incompatibleRoutes = findIncompatibleParallelRouteSlots(
        {
          '/': ['/@content/page'],
          '/photo/(.)[id]': ['/@modal/(.)photo/[id]/page'],
        },
        ['/@modal/default']
      )

      expect(incompatibleRoutes).toEqual([])
    })
  })
})
