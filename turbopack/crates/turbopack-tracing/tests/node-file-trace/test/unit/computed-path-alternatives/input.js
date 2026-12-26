const path = require('path')

// Each file requires another file, which is only traced when the file is analyzed.
let assigned
if (process.env.A) {
  assigned = path.join(__dirname, 'assigned-a.js')
} else {
  assigned = path.join(__dirname, 'assigned-b.js')
}
require(assigned)

// Only one of the alternatives is a computed path.
let reassigned = './reassigned-a.js'
if (process.env.B) reassigned = path.join(__dirname, 'reassigned-b.js')
require(reassigned)
