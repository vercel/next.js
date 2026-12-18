const fs = require('fs')

// This module is directly in the root of the traced filesystem, so
// `__dirname` is the root directory itself.
exports.listRoot = () => fs.readdirSync(__dirname)
