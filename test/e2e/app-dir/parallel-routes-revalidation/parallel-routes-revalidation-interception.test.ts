import { runParallelRoutesRevalidationTests } from '../parallel-routes-revalidation-test-utils'

// Run the revalidation cases in one deployment to share a single fixture cache.
// @force-gate !deploy
describe('parallel-routes-revalidation', () => {
  runParallelRoutesRevalidationTests(__dirname, 'interception')
})
