export function q() {
  return import('./a').then(({ a }) => a(2))
}
