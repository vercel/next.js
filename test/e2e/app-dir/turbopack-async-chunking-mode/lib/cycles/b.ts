import { shared } from './shared'

export const name = 'b'
export const sharedName = shared

export function loadA() {
  return import('./a')
}
