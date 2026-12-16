export function viaB() {
  return import('./b')
}

export function viaF(depth: number) {
  return import('./f').then(({ f }) => f(depth))
}
