import { CSS_ORDER_MODES, runCssOrderTests } from './css-order-navigation.util'

// TODO(deploy-test-completion): No deploy-specific incompatibility is
// documented.
// @force-gate !deploy
describe.each(CSS_ORDER_MODES.slice(0, 1))('css-order %s', (_label, value) => {
  runCssOrderTests(value)
})
