import { plainDep } from './library/plain.js'
import { aliasedDep } from './library/aliased.js'
import defaultDep from './library/default.js'
import * as unusedNamespace from './library/unused-namespace.js'
import * as usedNamespace from './library/used-namespace.js'
import { usedDep } from './library/used.js'
import { localUsedDep } from './library/local-used.js'
import { reexportUsedDep } from './library/reexport-used.js'
import { effectDep } from './effect.js'

// Used locally by a used export, re-exported under an unused name.
export function viaLocal() {
  return localUsedDep()
}

// Used locally by an unused export, re-exported under a used name.
export function unusedLocal() {
  return reexportUsedDep()
}

// Re-exporting imported bindings through a local export list is what is tested
// here: `export { plainDep } from './library/plain.js'` already removes it.
export {
  plainDep,
  aliasedDep as renamed,
  defaultDep as unusedDefault,
  unusedNamespace,
  usedNamespace,
  usedDep as used,
  localUsedDep as unusedReexport,
  reexportUsedDep as usedReexport,
  effectDep as unusedEffect,
}
