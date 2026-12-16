globalThis.selfEvaluations = (globalThis.selfEvaluations ?? 0) + 1

export function f(depth) {
  return depth > 0 ? import('./f.js').then(({ f }) => f(depth - 1)) : 'f done'
}

export function loadSelf() {
  return import('./f.js')
}
