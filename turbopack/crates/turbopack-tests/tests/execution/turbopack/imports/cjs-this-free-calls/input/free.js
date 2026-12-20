'use strict'

// Every export here is a function that never reads `this`, so calling it with the namespace as
// the receiver is indistinguishable from calling it without one.
exports.add = function (a, b) {
  return a + b
}
exports.double = (x) => x * 2

function increment(x) {
  return x + 1
}
exports.increment = increment

const triple = (x) => x * 3
exports.triple = triple

module.exports.viaModule = function () {
  return 'via-module'
}

exports.tag = function (strings) {
  return strings[0]
}
