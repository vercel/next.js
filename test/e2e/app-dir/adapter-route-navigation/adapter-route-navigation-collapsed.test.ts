import { registerAdapterRouteNavigationTests } from '../adapter-route-navigation-test-utils'

describe('adapter route navigation, collapseAdapterRoutes: true', () => {
  registerAdapterRouteNavigationTests(true, (run) => {
    // @force-gate prefetching
    it('prefetches page content before navigation', run)
  })
})
