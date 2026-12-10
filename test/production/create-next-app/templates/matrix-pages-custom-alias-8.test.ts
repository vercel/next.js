import 'e2e-utils'
import { registerMatrixTest } from './matrix.util'

// The default import-alias variants cover Webpack and Rspack.
// @force-gate turbopack
describe('CNA options matrix - pages', () => {
  registerMatrixTest({
    pagesOrApp: 'pages',
    variant: 8,
    importAlias: '--import-alias=@acme/*',
  })
})
