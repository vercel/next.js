export const name = 'b'

export function loadA() {
  return import('./a.js')
}
