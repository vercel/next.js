// The React Flight client bindings for the active bundler, loaded from a
// sidecar file (see ./load-sidecar.js). Which sidecar is decided by the caller
// of the runtime bundle (see ./sidecars.js).
const createSidecarRequire = require('./load-sidecar')
const sidecars = require('./sidecars')

// Resolved through the runtime bundle's aliases for the importing layer.
const sidecarRequire = createSidecarRequire({
  react: require('react'),
  'react-dom': require('react-dom'),
})

module.exports = sidecars.client()(sidecarRequire)
