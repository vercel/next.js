// `barrel.x` is not captured: the `export *` of a module that doesn't describe its exports
// might be the one providing it. `esm.x` is a known constant and is captured.
import { x } from './barrel.js'
import { x as esmX } from './esm.js'

console.log(x, esmX)
