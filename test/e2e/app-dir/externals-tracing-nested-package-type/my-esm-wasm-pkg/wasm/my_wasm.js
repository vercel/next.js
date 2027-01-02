// CommonJS, because `./package.json` sets `"type": "commonjs"`.
const path = require('path')

exports.add = (a, b) => a + b
exports.dir = path.basename(__dirname)
