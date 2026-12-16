export function b() {
  console.log('b')
  import('./a').then(({ a }) => a())
  return import('./target').then(({ target }) => target())
}
