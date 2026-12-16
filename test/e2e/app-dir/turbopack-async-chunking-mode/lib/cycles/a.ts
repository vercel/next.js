import { shared } from './shared'

export const name = 'a'
export const sharedName = shared

export function loadB() {
  return import('./b')
}
