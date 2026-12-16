globalThis.pairEvaluations ??= {}
globalThis.pairEvaluations.b = (globalThis.pairEvaluations.b ?? 0) + 1

export const name = 'b'

export function loadA() {
  return import('./a.js')
}
