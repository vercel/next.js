const path = require('path')

// Loads `parent.js` and not `parent/index.js`.
require(path.dirname(__dirname))
