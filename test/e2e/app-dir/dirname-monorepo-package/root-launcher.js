const { Worker } = require('worker_threads')

// This module is directly in the root of the generated code (the workspace
// root), so `__dirname` is the root directory itself.
exports.runRootWorker = (name) => {
  const worker = new Worker(__dirname + '/root-workers/' + name + '-worker.js')

  return new Promise((resolve, reject) => {
    worker.on('message', resolve)
    worker.on('error', reject)
    worker.on('exit', (code) => {
      if (code !== 0) {
        reject(new Error(`Worker stopped with exit code ${code}`))
      }
    })
  }).finally(() => worker.terminate())
}
