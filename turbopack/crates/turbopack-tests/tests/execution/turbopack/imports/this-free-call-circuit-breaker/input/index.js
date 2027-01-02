// An ESM export the analysis proves never reads `this` is called without the `(0, …)` wrapper,
// even from a circuit-breaker module that can't capture it. The functions are the generated code,
// so their source shows how each call was emitted.
import { callThisFree, callUsesThis, viaB } from './a.js'

function wrapperCount(fn) {
  return fn.toString().match(/\(0,\s*/g)?.length ?? 0
}

it('calls a this-free export from a circuit breaker without the wrapper', () => {
  expect(callThisFree()).toBe(2)
  expect(viaB()).toBe(2)
  expect(wrapperCount(callThisFree)).toBe(0)
})

it('keeps the wrapper for an export that reads `this`', () => {
  expect(callUsesThis()).toBe('no-this')
  expect(wrapperCount(callUsesThis)).toBe(1)
})
