import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { registerEdgeTests } from '../../e2e/app-dir/not-found/basic-utils'

describe('app dir - not-found - basic', () => {
  const fixture = nextTestSetup({
    files: join(__dirname, '../../e2e/app-dir/not-found/basic'),
    skipStart: true,
  })
  registerEdgeTests(fixture)
})
