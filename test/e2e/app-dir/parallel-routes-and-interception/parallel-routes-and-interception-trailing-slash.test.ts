import { runParallelRoutes } from '../parallel-routes-and-interception-utils'

runParallelRoutes(__dirname, true, (name, test) => {
  // @force-gate !deploy
  it(name, test)
})
