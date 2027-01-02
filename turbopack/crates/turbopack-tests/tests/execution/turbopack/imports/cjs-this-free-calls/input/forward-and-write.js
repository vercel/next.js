'use strict'

// Forwards, and then also writes to the forwarded exports object.
module.exports = require('./forward-and-write-target.js')
module.exports.extra = function () {
  return this === undefined ? 'no-this' : 'has-this'
}
