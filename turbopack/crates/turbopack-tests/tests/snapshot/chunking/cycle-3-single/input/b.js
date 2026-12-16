export function b() {
  return Promise.all([import('./a'), import('./c')])
}
