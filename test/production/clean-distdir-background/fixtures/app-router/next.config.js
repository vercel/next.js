require('./delay-deletion')
const fs = require('fs')
const path = require('path')

/** @type {import('next').NextConfig} */
module.exports = {
  compiler: {
    runAfterProductionCompile: async ({ distDir }) => {
      const exists = fs.existsSync(path.join(distDir, '_for_deletion_'))
      console.log(`old output exists after compile: ${exists}`)
    },
  },
}
