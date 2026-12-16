import './second.js'
import './first.js'

globalThis.lazyEdgeTopLevelRequireOrder.push('group')

export const value = 'group-value'
