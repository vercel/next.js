import { runParallelRoutes } from '../parallel-routes-and-interception-utils'

runParallelRoutes(__dirname, false, (name, test) => {
  // @force-gate !deploy
  it(name, test)
})
