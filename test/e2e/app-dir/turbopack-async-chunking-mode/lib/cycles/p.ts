export function viaA() {
  return import('./a')
}

export function viaF(depth: number) {
  return import('./f').then(({ f }) => f(depth))
}
