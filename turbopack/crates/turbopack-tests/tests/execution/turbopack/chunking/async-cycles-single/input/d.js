globalThis.cycleEvaluations ??= {}
globalThis.cycleEvaluations.d = (globalThis.cycleEvaluations.d ?? 0) + 1

export const name = 'd'

export function loadC() {
  return import('./c.js')
}

export function loadE() {
  return import('./e.js')
}
