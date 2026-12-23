import * as a from './a.js'

// Not statically known, so this reads the export from the facade.
const name = ['aReadD'].join('')
export const viaConstant = a[name]()
