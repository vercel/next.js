// prettier-ignore
import defer * as lib from './lib.js'
// prettier-ignore
import defer * as barrel from './barrel.js'

export function useLib() {
  return lib.used
}

export function useBarrel() {
  // Resolved to `reexported.js`, evaluating `barrel.js` first
  return barrel.reexported
}

export async function dynamicLib() {
  // prettier-ignore
  const ns = await import.defer('./dynamic.js')
  return ns.value
}

useLib()
useBarrel()
dynamicLib()
