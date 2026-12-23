import { CSS_ORDER_MODES, runCssOrderTests } from './css-order-navigation.util'

// @force-gate dev && webpack
describe.each(CSS_ORDER_MODES.slice(0, 1))('css-order %s', (_label, value) => {
  runCssOrderTests(value, 'basic')
})
