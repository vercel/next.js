// Entry of a React Flight sidecar (see ../load-sidecar.js). `react` and
// `react-dom` are externals, provided by the `require` the runtime bundle passes.
if (process.env.__NEXT_EXPERIMENTAL_REACT) {
  module.exports = {
    server: require('next/dist/compiled/react-server-dom-webpack-experimental/server.node'),
    static: require('next/dist/compiled/react-server-dom-webpack-experimental/static.node'),
  }
} else {
  module.exports = {
    server: require('next/dist/compiled/react-server-dom-webpack/server.node'),
    static: require('next/dist/compiled/react-server-dom-webpack/static.node'),
  }
}
