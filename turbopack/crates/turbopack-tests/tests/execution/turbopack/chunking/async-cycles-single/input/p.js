export function viaA() {
  return import('./a.js')
}

export function viaF(depth) {
  return import('./f.js').then(({ f }) => f(depth))
}
