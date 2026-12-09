import 'e2e-utils'
import { registerMatrixTest } from './matrix.util'

// The default import-alias variants cover Webpack and Rspack.
// @force-gate turbopack
describe('CNA options matrix - app', () => {
  registerMatrixTest({
    pagesOrApp: 'app',
    variant: 5,
    importAlias: '--import-alias=@acme/*',
  })
})
