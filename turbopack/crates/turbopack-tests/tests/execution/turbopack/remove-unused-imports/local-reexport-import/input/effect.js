// Not side-effect free: it has to be evaluated even if `effectDep` is unused.
globalThis.effectEvaluated = true

export function effectDep() {
  return 'effect'
}
