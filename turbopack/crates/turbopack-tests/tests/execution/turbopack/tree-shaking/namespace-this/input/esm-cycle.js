import * as cjs from './cjs-cycle.cjs'

export const label = 'esm-cjs-cycle'

export function read() {
  return this.label
}

export function viaCjs() {
  return cjs.ping()
}
