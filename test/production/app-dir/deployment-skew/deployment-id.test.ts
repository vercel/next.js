import { runTests } from './setup'

describe('segment cache (deployment skew)', () => {
  describe('with NEXT_DEPLOYMENT_ID', () => {
    runTests('DEPLOYMENT_ID')
  })
})
