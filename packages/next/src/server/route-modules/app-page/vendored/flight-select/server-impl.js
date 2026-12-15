// The React Flight server and static bindings for the active bundler, loaded
// from a sidecar file (see ./load-sidecar.js). Which sidecar is decided by the
// caller of the runtime bundle (see ./sidecars.js). `server.node.js` and
// `static.node.js` both re-export from this module, so they share a single
// instance per runtime bundle instance and layer, like the `server.node` and
// `static.node` entries of the React package share their implementation.
const createSidecarRequire = require('./load-sidecar')
const sidecars = require('./sidecars')

// Resolved through the runtime bundle's aliases for the importing layer.
const sidecarRequire = createSidecarRequire({
  react: require('react'),
  'react-dom': require('react-dom'),
})

module.exports = sidecars.server()(sidecarRequire)
