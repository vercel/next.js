// `a.js` is in a cycle with `cycle.js`, so its imports are linked before any of them evaluates.
// `other.js` is not in a cycle, so it reaches `target.js` through an ordinary import while
// `target.js` is only reserved.
import { log } from './log.js'
import './other.js'
import * as target from './target.js'
import './cycle.js'

export const nsFromCycle = target
log.push('a')
