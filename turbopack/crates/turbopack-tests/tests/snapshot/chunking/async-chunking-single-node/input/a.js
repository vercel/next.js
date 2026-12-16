import { shared } from './shared'

export function a() {
  console.log('a', shared)
  import('./b').then(({ b }) => b())
  return import('./target').then(({ target }) => target())
}
