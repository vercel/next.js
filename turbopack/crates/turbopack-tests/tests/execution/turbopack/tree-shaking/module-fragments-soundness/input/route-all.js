import * as ns from './ns-lib'

export function runAll() {
  return Object.keys(ns)
    .sort()
    .map((k) => ns[k]())
}
