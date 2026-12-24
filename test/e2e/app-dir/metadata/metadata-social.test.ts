import { registerMetadataTests } from '../metadata-test-suite'

// @force-gate dev && webpack
describe('app dir - metadata', () => {
  registerMetadataTests('social')
})
