const path = require('path')

// Each file requires another file, which is only traced when the file is analyzed.
require(path.join(__dirname, 'joined.js'))
require(__dirname + '/concatenated.js')

// The trailing slash selects `lib/index.js` instead of `lib.js`.
require(__dirname + '/lib/')

// A trailing `/.` or `/..` also only selects a directory.
require(__dirname + '/dot/.')
require(__dirname + '/dot-dot/sub/..')

// These require a directory that contains the module, which prefers `<directory>.js`.
require('./self/main.js')
require('./parent/sub/main.js')
