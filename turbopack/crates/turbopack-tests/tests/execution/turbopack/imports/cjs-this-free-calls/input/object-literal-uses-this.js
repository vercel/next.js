'use strict'

function receiver() {
  return this === undefined ? 'no-this' : 'has-this'
}

module.exports = {
  methodUsesThis: receiver,
}
