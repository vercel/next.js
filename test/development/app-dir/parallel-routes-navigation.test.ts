import { join } from 'path'
import { runParallelRoutes } from '../../e2e/app-dir/parallel-routes-and-interception-utils'

runParallelRoutes(
  join(__dirname, '../../e2e/app-dir/parallel-routes-and-interception'),
  false,
  it,
  'navigation'
)
