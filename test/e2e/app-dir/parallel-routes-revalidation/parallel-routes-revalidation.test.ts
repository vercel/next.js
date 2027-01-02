import { isNextDeploy } from 'e2e-utils'
import { runParallelRoutesRevalidationTests } from '../parallel-routes-revalidation-test-utils'

describe('parallel-routes-revalidation', () => {
  runParallelRoutesRevalidationTests(
    __dirname,
    isNextDeploy ? 'all' : 'revalidation'
  )
})
