import { shared } from './shared.js'

export { shared }

export function loadH() {
  return import('./h.js')
}

export function loadTarget() {
  return import('./target.js')
}
