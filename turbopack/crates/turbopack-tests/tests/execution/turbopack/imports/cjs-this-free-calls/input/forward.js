'use strict'

// Shaped like `react/index.js`: the branch is decided at compile time.
if (process.env.NODE_ENV === 'production') {
  module.exports = require('./forward-target.js')
} else {
  module.exports = require('./uses-this.js')
}
