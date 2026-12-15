;(globalThis.lazyEdgeTopLevelRequireOrder ??= []).push('x:before-require')
require('./group.js')
globalThis.lazyEdgeTopLevelRequireOrder.push('x:after-require')

export {}
