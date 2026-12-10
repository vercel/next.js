import { runCssOrderBackAgainTests } from './css-order-back-again.util'
import { TURBO_MODES } from './css-order.util'

// TODO(deploy-test-completion): No deploy-specific incompatibility is
// documented.
// Object-form graph CSS chunking is only supported by Turbopack.
// @force-gate turbopack && !deploy
describe.each(TURBO_MODES.slice(2))('css-order %s', (label, value) => {
  runCssOrderBackAgainTests(label, value)
})
