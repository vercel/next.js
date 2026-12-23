import { log } from './log.js'

log.push('target')
export const instance = log.filter((entry) => entry === 'target').length
