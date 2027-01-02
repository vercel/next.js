const fs = require('fs')
const path = require('path')

/** @type {import('next').NextConfig} */
module.exports = {
  env: {
    // Inlined, so that a response always shows the build that rendered it.
    BUILD_VERSION: fs
      .readFileSync(path.join(__dirname, 'version.txt'), 'utf8')
      .trim(),
  },
}
