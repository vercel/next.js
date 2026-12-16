// Entry of a React Flight sidecar (see ../load-sidecar.js). `react` and
// `react-dom` are externals, provided by the `require` the runtime bundle passes.
if (process.env.__NEXT_EXPERIMENTAL_REACT) {
  module.exports = {
    server: require('next/dist/compiled/react-server-dom-turbopack-experimental/server.node'),
    static: require('next/dist/compiled/react-server-dom-turbopack-experimental/static.node'),
  }
} else {
  module.exports = {
    server: require('next/dist/compiled/react-server-dom-turbopack/server.node'),
    static: require('next/dist/compiled/react-server-dom-turbopack/static.node'),
  }
}
