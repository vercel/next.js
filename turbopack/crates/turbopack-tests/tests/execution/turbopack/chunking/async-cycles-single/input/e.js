globalThis.cycleEvaluations ??= {}
globalThis.cycleEvaluations.e = (globalThis.cycleEvaluations.e ?? 0) + 1

export const name = 'e'

export function loadC() {
  return import('./c.js')
}

export function loadD() {
  return import('./d.js')
}
