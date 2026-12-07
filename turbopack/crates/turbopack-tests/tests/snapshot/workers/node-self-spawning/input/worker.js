// A Node worker thread that spawns another instance of itself.
const { Worker } = require('node:worker_threads')

new Worker(__filename)
