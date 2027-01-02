// A webpack loader, which Turbopack runs in Node.js during the compilation.
// It exposes details of the process it runs in, which must match what the main
// `next build` process provides even when the compilation runs in the build
// worker.
const inspector = require('inspector')

module.exports = function (source) {
  if (this.resourcePath.endsWith('compile-env.probe')) {
    // `next build --experimental-build-mode compile` sets this from the
    // config's `env` in `process.env`, as the normal build inlines it later.
    const value = process.env.TURBOPACK_BUILD_WORKER_COMPILE_ENV
    if (source.trim() === 'required' && value !== 'from-next-config') {
      throw new Error(`missing compile-mode env: ${String(value)}`)
    }
    return `export default ${JSON.stringify(String(value))}`
  }

  const value = this.resourcePath.endsWith('inspector.probe')
    ? // Whether the loader's process has an open inspector.
      inspector.url()
      ? 'open'
      : 'closed'
    : // An environment variable `next build` set from the config.
      String(process.env.NEXT_DEPLOYMENT_ID)
  return `export default ${JSON.stringify(value)}`
}
