/** @type {import('next').NextConfig} */
module.exports = {
  experimental: {
    // This test covers the socket connection used by child processes. Worker
    // threads, the default on unaffected Node.js versions, don't use it.
    turbopackPluginRuntimeStrategy: 'childProcesses',
  },
}
