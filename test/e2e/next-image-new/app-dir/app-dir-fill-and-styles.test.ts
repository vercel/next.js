import { nextTestSetup } from 'e2e-utils'
import { registerImageStyleTests } from '../image-style-tests'

// Other modes use the existing rendering fixture.
// @force-gate dev && !turbopack
describe('Image Component App Dir Tests', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    disableAutoSkewProtection: true,
  })
  registerImageStyleTests(next)
})
