import { unusedDep } from './library/unused.js'
import { aliasedDep } from './library/aliased.js'
import { usedDep } from './library/used.js'
import { keptDep } from './library/kept.js'

function unused() {
  return unusedDep()
}

function aliased() {
  return aliasedDep()
}

function used() {
  return usedDep()
}

function unusedKept() {
  return keptDep()
}

// The local export list is what is tested here: `export function unused()`
// already removes `./library/unused.js`.
export { unused, aliased as renamed, used, unusedKept, keptDep as kept }
