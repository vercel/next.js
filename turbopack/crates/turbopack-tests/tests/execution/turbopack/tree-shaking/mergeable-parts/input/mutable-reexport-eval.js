import { sharedA, sharedB, setSharedA } from './mutable-source.js'

export function readSharedWithEval() {
  return sharedA + sharedB + eval('0')
}

export function updateShared(next) {
  setSharedA(next)
  return sharedA + sharedB
}
