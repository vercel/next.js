export function viaB() {
  return import('./b.js')
}

export function viaF(depth) {
  return import('./f.js').then(({ f }) => f(depth))
}

export function loadF() {
  return import('./f.js')
}
