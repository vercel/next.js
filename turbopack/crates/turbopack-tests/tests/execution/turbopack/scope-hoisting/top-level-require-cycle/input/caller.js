import { order } from './order.js'

export function base() {
  return 42
}

order.push('before require')
export const value = require('./callee.js').read()
order.push('after require')
