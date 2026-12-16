export function r() {
  return import('./c').then(({ c }) => c())
}
