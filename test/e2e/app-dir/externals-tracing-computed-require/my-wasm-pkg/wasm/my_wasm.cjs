const fs = require('fs')
const path = require('path')

// Like wasm-bindgen glue code, the binary is read relative to this file.
const bytes = fs.readFileSync(path.join(__dirname, 'my_wasm_bg.wasm'))

exports.wasmByteLength = bytes.length
exports.add = (a, b) => a + b
