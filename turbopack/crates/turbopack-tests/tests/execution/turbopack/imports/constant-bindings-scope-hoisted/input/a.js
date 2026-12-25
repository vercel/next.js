import { x, f } from './dep.js'

export function readA() {
  return x
}

export function callA() {
  return f()
}
