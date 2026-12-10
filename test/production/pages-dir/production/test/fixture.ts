/* eslint-env jest */
import path from 'path'
import { nextTestSetup } from 'e2e-utils'

if (process.env.NEXT_TEST_WASM || process.env.NEXT_TEST_WASM_AFTER_JEST) {
  jest.setTimeout(120 * 1000)
}

export function setupProductionPages() {
  return nextTestSetup({
    files: path.join(__dirname, '../fixture'),
    dependencies: {
      nanoid: '3.1.30',
      'es5-ext': '0.10.53',
    },
  })
}
