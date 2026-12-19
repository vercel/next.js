import { runCssOrderInitialLoadTests } from './css-order-initial-load.util'
import { TURBO_MODES } from './css-order.util'

// TODO(deploy-test-completion): No deploy-specific incompatibility is
// documented.
// Object-form graph CSS chunking is only supported by Turbopack.
// @force-gate turbopack && !deploy
describe.each(TURBO_MODES.slice(2))('css-order %s', (_label, value) => {
  runCssOrderInitialLoadTests(value)
})
