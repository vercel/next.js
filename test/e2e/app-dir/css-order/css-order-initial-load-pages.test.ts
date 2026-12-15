import { runCssOrderInitialLoadTests } from './css-order-initial-load.util'
import { CSS_ORDER_MODES } from './css-order-navigation.util'

// Other modes exercise both routers in one fixture.
// @force-gate dev && !turbopack
describe.each(CSS_ORDER_MODES.slice(0, 1))('css-order %s', (_label, value) => {
  runCssOrderInitialLoadTests(value, 'pages')
})
