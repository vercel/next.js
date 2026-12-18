import { extVal } from './ext-state'

// Unannotated eager read of an imported live binding (with NO other init statements) must run in
// initialization rather than being deferred past cross-module mutations.
export const snapExt = extVal
export function extOnlyA() {
  return 'EXT_A'
}
