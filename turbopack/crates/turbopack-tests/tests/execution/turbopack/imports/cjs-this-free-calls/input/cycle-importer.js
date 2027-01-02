import { cycleExport } from './cycle-cjs.js'

export function callCycleExport() {
  return cycleExport()
}
