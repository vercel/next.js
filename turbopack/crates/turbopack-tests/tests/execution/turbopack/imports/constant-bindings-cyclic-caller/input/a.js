import { x, f } from './b.js'
// `c.js` imports `a.js` back, so it evaluates before the rest of this module and calls
// `read()` while this module's own bindings are not initialized yet.
import './c.js'

export function read() {
  return x
}

export function call() {
  return f()
}
