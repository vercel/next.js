export function b() {
  return import('./a').then(({ a }) => a())
}
