import { callGetter } from './attached-helper'

// Transitive attached write (`obj.k = 2`) reached through a helper (`getObj`) passed to a pure
// call when there are no other init statements: `snapClosure` must observe `1`, not `2`.
const obj = { k: 1 }
export function getObj() {
  return obj
}
export const snapClosure = /*#__PURE__*/ callGetter(getObj)
obj.k = 2
export function closureOnlyA() {
  return 'CLOSURE_A'
}
