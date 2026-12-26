import { nextTestSetup } from 'e2e-utils'
import { registerNestedIndexTests } from '../nested-index-tests'

// @force-gate dev && !turbopack
describe('nested index.js', () => {
  const { next, isTurbopack } = nextTestSetup({ files: __dirname })
  registerNestedIndexTests(next, isTurbopack)
})
