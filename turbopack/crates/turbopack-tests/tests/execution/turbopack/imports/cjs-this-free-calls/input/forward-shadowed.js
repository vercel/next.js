'use strict'

// `require` is a local function here, not the CommonJS `require`.
const require = function () {
  return {
    shadowed() {
      return this === undefined ? 'no-this' : 'has-this'
    },
  }
}
module.exports = require('./forward-target.js')
