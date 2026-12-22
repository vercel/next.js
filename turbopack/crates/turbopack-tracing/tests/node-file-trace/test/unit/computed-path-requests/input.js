const { fork } = require('child_process')
const path = require('path')

// Each file requires another file, which is only traced when the file is analyzed.
import(path.join(__dirname, 'imported.js'))
fork(path.join(__dirname, 'forked.js'))
require.resolve(path.join(__dirname, 'resolved.js'))
require(require.resolve(path.join(__dirname, 'resolved-required.js')))

// The path of another file is derived from the result of `require.resolve()`, so
// that file is only analyzed when the result is known.
const resolved = require.resolve(path.join(__dirname, 'resolved.js'))
require(path.join(path.dirname(resolved), 'derived.js'))
