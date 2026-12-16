export function a() {
  return import('./b').then(({ b }) => b())
}
