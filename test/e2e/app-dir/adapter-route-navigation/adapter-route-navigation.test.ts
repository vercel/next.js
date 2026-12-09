import { registerAdapterRouteNavigationTests } from '../adapter-route-navigation-test-utils'

describe('adapter route navigation, collapseAdapterRoutes: false', () => {
  registerAdapterRouteNavigationTests(false, (run) => {
    // @force-gate prefetching
    it('prefetches page content before navigation', run)
  })
})
