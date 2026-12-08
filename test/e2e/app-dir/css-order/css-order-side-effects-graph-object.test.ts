import { runCssOrderSideEffectsTests } from './css-order-side-effects.util'
import { TURBO_MODES } from './css-order.util'

// The fixture creates dummy packages locally; they are unavailable to deployment builds.
// Object-form graph CSS chunking is only supported by Turbopack.
// @force-gate turbopack && !deploy
describe.each(TURBO_MODES.slice(2))(
  'css-order sideEffects %s',
  (_label, value) => {
    runCssOrderSideEffectsTests(value, it)
  }
)
