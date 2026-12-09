import { runTests } from './tsconfig-path-reloading.util'

describe('tsconfig-path-reloading', () => {
  describe('tsconfig without baseUrl added after starting dev', () => {
    runTests({ testBaseUrl: false, addAfterStart: true })
  })
})
