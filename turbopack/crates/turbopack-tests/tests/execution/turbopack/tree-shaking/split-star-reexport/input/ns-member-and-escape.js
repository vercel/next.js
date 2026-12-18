import * as ns from './handlers'

export function run() {
  return {
    get: ns.GET(),
    post: ns.POST(),
    keys: Object.keys(ns).sort(),
  }
}
