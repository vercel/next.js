'use strict'

module.exports = function () {
  return this === undefined ? 'no-this' : 'has-this'
}
