import { runTests } from './setup'

describe('segment cache (deployment skew)', () => {
  describe('with BUILD_ID', () => {
    runTests('BUILD_ID')
  })
})
