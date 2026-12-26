'use strict'

function receiver() {
  return this === undefined ? 'no-this' : 'has-this'
}

exports.compound = function () {
  return 'first'
}
// Replaces the export with a function that may observe `this`.
exports.compound &&= receiver
