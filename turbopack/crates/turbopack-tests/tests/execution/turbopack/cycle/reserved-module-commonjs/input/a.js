// `a.js` is in a cycle with `cycle.js`, so `target.js` is reserved when `requirer.js` runs.
import { log } from './log.js'
import './requirer.js'
import * as target from './target.js'
import './cycle.js'

export { target }
log.push('a')
