const { parentPort } = require('worker_threads')

parentPort.postMessage('worker b')
