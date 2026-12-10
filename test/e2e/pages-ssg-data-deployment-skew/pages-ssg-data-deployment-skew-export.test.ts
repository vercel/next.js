import { registerProductionTests } from '../pages-ssg-data-deployment-skew-test-utils'

// This case switches between two local production builds.
// @force-gate start && !windows
describe('pages ssg data deployment skew - hard navigate when a new deployment occurs', () => {
  registerProductionTests(__dirname, {
    name: 'with build id (output export)',
    OUTPUT_MODE: 'export',
  })
})
