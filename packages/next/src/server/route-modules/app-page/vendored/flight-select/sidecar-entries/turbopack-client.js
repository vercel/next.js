// Entry of a React Flight sidecar (see ../load-sidecar.js). `react` and
// `react-dom` are externals, provided by the `require` the runtime bundle passes.
if (process.env.__NEXT_EXPERIMENTAL_REACT) {
  module.exports = require('next/dist/compiled/react-server-dom-turbopack-experimental/client.node')
} else {
  module.exports = require('next/dist/compiled/react-server-dom-turbopack/client.node')
}
