'use strict'

module.exports = {
  // `super` looks the method up on the prototype, but calls it with this method's receiver.
  superReceiver() {
    return super.toString()
  },
}
