// When `c.js` calls `read`, the import of `shared.js` has not started, but `shared.js` is evaluated.
import './c.js'
import { shared } from './shared.js'

export function read() {
  return shared
}
