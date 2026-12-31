const { parentPort } = require('worker_threads')

parentPort.postMessage('root worker b')
