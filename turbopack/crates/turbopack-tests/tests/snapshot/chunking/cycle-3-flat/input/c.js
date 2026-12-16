export function c() {
  return Promise.all([import('./a'), import('./b')])
}
