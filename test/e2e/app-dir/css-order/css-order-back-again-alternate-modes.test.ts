import {
  BACK_AGAIN_MODES,
  runCssOrderBackAgainTests,
} from './css-order-back-again.util'

// TODO(deploy-test-completion): No deploy-specific incompatibility is
// documented.
// @force-gate !deploy
describe.each(BACK_AGAIN_MODES.slice(1, 2))('css-order %s', (label, value) => {
  runCssOrderBackAgainTests(label, value)
})
