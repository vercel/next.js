import { runUseCacheTests } from '../use-cache-test-utils'

// @force-gate dev && webpack
describe('use-cache', () => {
  runUseCacheTests('draft-mode-and-diagnostics')
})
