// The renderer's SSR bundle for Node, in the mode the app is built in. The route
// entry of a page on the native RSC runtime imports it, and the app's build keeps
// only the branch it takes.
if (process.env.NODE_ENV === 'development') {
  module.exports = require('next/dist/native-rsc-runtime/ssr.node.dev.js')
} else {
  module.exports = require('next/dist/native-rsc-runtime/ssr.node.prod.js')
}
