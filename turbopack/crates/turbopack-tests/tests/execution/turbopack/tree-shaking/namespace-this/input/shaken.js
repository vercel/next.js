export const unusedSecret = 'UNUSED_THIS_SIBLING_MARKER'
export const unusedSecretUsed = __webpack_exports_info__.unusedSecret.used

export function usesThis() {
  return this.unusedSecret
}

export function pure() {
  return 'pure'
}

export function nestedFn() {
  return function () {
    return this
  }.call({ ok: true }).ok
}

export const arrow = () => typeof this
