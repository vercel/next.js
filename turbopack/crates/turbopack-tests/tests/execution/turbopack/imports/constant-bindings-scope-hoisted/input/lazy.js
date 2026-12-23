import { x, f } from './dep.js'

export function lazy() {
  return `${x}${f()}`
}
