// `a.js` is in a cycle with `cycle.js`, so `target.js` is linked before `delete.js` runs.
import { log } from './log.js'
import './delete.js'
import * as target from './target.js'
import './cycle.js'

export { target }
export const readInstance = () => target.instance
log.push('a')
