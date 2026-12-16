// Forward non-hoisted dependency (`laterB`) read by a `/*#__PURE__*/` call: must stay in init so
// `laterB` is NOT hoisted into an earlier provider partition before `pureForwardB` evaluates.
function getLaterB() {
  return laterB
}
export const pureForwardB = /*#__PURE__*/ getLaterB()
export var laterB = 42
export function forwardOnlyA() {
  return 'FWD_A'
}
