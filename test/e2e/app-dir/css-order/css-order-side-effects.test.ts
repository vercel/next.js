import { CSS_ORDER_MODES } from './css-order-navigation.util'
import { runCssOrderSideEffectsTests } from './css-order-side-effects.util'

// The fixture creates dummy packages locally; they are unavailable to deployment builds.
// @force-gate !deploy
describe.each(CSS_ORDER_MODES.slice(0, 1))(
  'css-order sideEffects %s',
  (_label, value) => {
    runCssOrderSideEffectsTests(value, (name, body) => {
      // @gate turbopack
      it(name, body)
    })
  }
)
