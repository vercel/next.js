export const unusedSecret = 'UNUSED_THIS_SIBLING_MARKER'

export function usesThis() {
  return this.unusedSecret
}

export function pure() {
  return 'pure'
}
