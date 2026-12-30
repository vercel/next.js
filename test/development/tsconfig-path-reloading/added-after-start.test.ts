import { runTests } from './tsconfig-path-reloading.util'

describe('tsconfig-path-reloading', () => {
  describe('tsconfig added after starting dev', () => {
    runTests({ testBaseUrl: true, addAfterStart: true })
  })
})
