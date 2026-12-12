const fs = require('fs')
const path = require('path')

/** @type {import('next').NextConfig} */
module.exports = {
  // A stable build ID makes the output of builds comparable.
  generateBuildId: () => 'test-build-id',
  experimental: {
    clearAfterBuild: true,
    deferredEntries: ['/deferred', '/deferred-route'],
    onBeforeDeferredEntries: async () => {
      // Records that the deferred entries were built in a separate phase.
      fs.appendFileSync(
        path.join(__dirname, '.deferred-callback-log'),
        'callback\n'
      )
    },
  },
}
