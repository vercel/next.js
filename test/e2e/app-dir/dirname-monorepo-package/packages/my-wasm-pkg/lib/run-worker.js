const path = require('path')
const { Worker } = require('worker_threads')

// Runs a worker selected at runtime, with a path built from `__dirname`. The
// bundler creates a context of the matching worker files; at runtime the
// request is the real path.
exports.runWorker = (name, concat) => {
  const worker = concat
    ? // Keeps the `/../` segment as written.
      new Worker(__dirname + '/../workers/' + name + '-worker.js')
    : new Worker(path.join(__dirname, '..', 'workers', `${name}-worker.js`))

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
