globalThis.pairEvaluations ??= {}
globalThis.pairEvaluations.a = (globalThis.pairEvaluations.a ?? 0) + 1

export const name = 'a'

export function loadB() {
  return import('./b.js')
}
