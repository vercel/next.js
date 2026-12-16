export function q() {
  return import('./b').then(({ b }) => b())
}
