import { registerAppDirLinkTests } from '../app-basic-test-suite'

// @force-gate dev && webpack
describe('app dir - basic', () => {
  registerAppDirLinkTests('history')
})
