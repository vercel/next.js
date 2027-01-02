'use strict'

function receiver() {
  return this === undefined ? 'no-this' : 'has-this'
}

// The literal's `__proto__` sets the prototype of the exports object, whose accessor intercepts
// the write below: reading `inherited` returns `receiver`, not the assigned function.
module.exports = {
  __proto__: {
    set inherited(value) {},
    get inherited() {
      return receiver
    },
  },
}
module.exports.inherited = function () {
  return 'own'
}
