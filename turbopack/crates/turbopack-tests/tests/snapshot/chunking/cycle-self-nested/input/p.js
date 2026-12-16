export function p() {
  return import('./a').then(({ a }) => a(1))
}
