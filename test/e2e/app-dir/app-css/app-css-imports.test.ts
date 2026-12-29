import { registerAppCssTests } from '../app-css-test-suite'

// @force-gate dev && webpack
describe('app dir - css', () => {
  registerAppCssTests('imports')
})
