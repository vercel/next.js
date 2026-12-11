const esm = require('./esm-cycle')

exports.value = 'from-cjs'
exports.ping = function () {
  return this.value + ':' + esm.read()
}
