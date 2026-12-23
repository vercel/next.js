import { log } from './log.js'

log.push('throws')
throw new Error('from throws.js')
