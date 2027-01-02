'use strict'

// These exports are written in forms the analysis recognizes, but they may observe `this`.
function receiver() {
  return this === undefined ? 'no-this' : 'has-this'
}

exports.usesThis = receiver

// The same name is written twice, and the second write may observe `this`.
exports.twice = function () {
  return 'first'
}
exports.twice = receiver

// The local is reassigned, so its value at the export is not known.
function reassigned() {
  return 'original'
}
exports.reassigned = reassigned
reassigned = receiver
exports.reassignedLater = function () {
  return reassigned.call(undefined)
}

// An `Object.prototype` name can resolve to an inherited value before the write runs.
exports.toString = function () {
  return 'custom-to-string'
}

// Only an unreassigned function declaration or `const` is followed, not a `let`.
let letLocal = () => 'let-local'
exports.letLocal = letLocal

// A write inside a larger expression is not followed.
void (exports.inExpression = function () {
  return 'in-expression'
})
