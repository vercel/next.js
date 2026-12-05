// The renderer's native-imports bundle for Node, in the mode the app is built in. The
// wrapper Turbopack generates for a native import (such as a Go package) imports it, and
// the app's build keeps only the branch it takes.
if (process.env.NODE_ENV === 'development') {
  module.exports = require('next/dist/native-rsc-runtime/native-imports.node.dev.js')
} else {
  module.exports = require('next/dist/native-rsc-runtime/native-imports.node.prod.js')
}
