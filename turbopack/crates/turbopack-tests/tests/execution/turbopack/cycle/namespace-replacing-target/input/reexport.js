import { log } from './log.js'

// With module fragments, importing `something` through this star re-export goes through a module
// that runs the side effects below and then takes over the namespace of `inner.js`.
export * from './inner.js'
log.push('reexport')
