import { runCssOrderInitialLoadTests } from './css-order-initial-load.util'
import { CSS_ORDER_MODES } from './css-order-navigation.util'

// TODO(deploy-test-completion): No deploy-specific incompatibility is
// documented.
// @force-gate !deploy
describe.each(CSS_ORDER_MODES.slice(1, 2))('css-order %s', (_label, value) => {
  runCssOrderInitialLoadTests(value)
})
