'use strict'

// The condition is not known at compile time, so either module could be the exports.
if (globalThis.__cjsThisFreeCallsFlag) {
  module.exports = require('./forward-target-unknown-a.js')
} else {
  module.exports = require('./forward-target-unknown-b.js')
}
