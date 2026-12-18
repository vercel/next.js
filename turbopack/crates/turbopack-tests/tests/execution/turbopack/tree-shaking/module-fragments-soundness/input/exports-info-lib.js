export const a = 'A'
export const b = 'B'
export function inspectExportsInfo() {
  return {
    aUsed: __webpack_exports_info__.a.used,
    bUsed: __webpack_exports_info__.b.used,
  }
}
