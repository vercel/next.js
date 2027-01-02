import { shared } from './shared.js'

export { shared }

export function loadTarget() {
  return import('./target.js')
}
