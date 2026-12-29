import { isNextDev } from 'e2e-utils'
import { shouldUseTurbopack } from 'next-test-utils'
import { runCssOrderInitialLoadTests } from './css-order-initial-load.util'
import { CSS_ORDER_MODES } from './css-order-navigation.util'

// TODO(deploy-test-completion): No deploy-specific incompatibility is
// documented.
// @force-gate !deploy
describe.each(CSS_ORDER_MODES.slice(0, 1))('css-order %s', (_label, value) => {
  const split = isNextDev && !shouldUseTurbopack()
  runCssOrderInitialLoadTests(value, split ? 'app' : undefined)
})
