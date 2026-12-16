export function a() {
  return Promise.all([import('./b'), import('./c')])
}
