import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'node:path'

export function setupAppActionTest() {
  const files = join(__dirname, 'actions')
  return nextTestSetup({
    files,
    overrideFiles: process.env.TEST_NODE_MIDDLEWARE
      ? {
          'middleware.js': new FileRef(join(files, 'middleware-node.js')),
        }
      : {},
    dependencies: {
      nanoid: '4.0.1',
      'server-only': 'latest',
    },
  })
}
