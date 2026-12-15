import { registerAppDirRenderingTests } from '../app-basic-test-suite'

// @force-gate !deploy
describe('app dir - basic', () => {
  registerAppDirRenderingTests('navigation')
})
