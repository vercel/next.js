// `a.js` and `b.js` import each other, so both are circuit breakers and their imports are read
// through the namespace instead of being captured.
import { thisFree, usesThis } from './lib.js'
import { fromB } from './b.js'

export function callThisFree() {
  return thisFree(1)
}

export function callUsesThis() {
  return usesThis()
}

export function viaB() {
  return fromB()
}
