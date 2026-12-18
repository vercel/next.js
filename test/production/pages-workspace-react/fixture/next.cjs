const path = require('node:path')

process.chdir(path.join(__dirname, 'apps/foo'))
require('next/dist/bin/next')
