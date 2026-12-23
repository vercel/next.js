import { join } from 'path'
import { runRouteInterception } from '../../e2e/app-dir/parallel-routes-and-interception-utils'

runRouteInterception(
  join(__dirname, '../../e2e/app-dir/parallel-routes-and-interception'),
  false,
  'dynamic'
)
