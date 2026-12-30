import { registerProductionTests } from '../pages-ssg-data-deployment-skew-test-utils'

// This case switches between two local production builds.
// @force-gate start && !windows
describe('pages ssg data deployment skew - hard navigate when a new deployment occurs', () => {
  registerProductionTests(__dirname, {
    name: 'with deployment id',
    NEXT_DEPLOYMENT_ID1: 'deployment-id-1',
    NEXT_DEPLOYMENT_ID2: 'deployment-id-2',
  })
})
