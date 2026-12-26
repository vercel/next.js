import { base } from './caller.js'
import { order } from './order.js'

order.push('callee')

export function read() {
  return base()
}
