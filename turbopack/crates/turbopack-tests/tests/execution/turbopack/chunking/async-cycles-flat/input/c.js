globalThis.cycleEvaluations ??= {}
globalThis.cycleEvaluations.c = (globalThis.cycleEvaluations.c ?? 0) + 1

export const name = 'c'

export function loadD() {
  return import('./d.js')
}

export function loadE() {
  return import('./e.js')
}
