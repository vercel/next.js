const { Worker } = require('node:worker_threads')
const path = require('path')

it('should run a worker thread that spawns itself recursively', async () => {
  const worker = new Worker(path.join(__dirname, 'worker.js'), {
    workerData: { depth: 1 },
  })

  try {
    const chain = await new Promise((resolve, reject) => {
      worker.on('message', resolve)
      worker.on('error', reject)
      worker.on('exit', (code) => {
        if (code !== 0) {
          reject(new Error(`Worker stopped with exit code ${code}`))
        }
      })
    })

    // Each nested worker is the same entry chunk, spawned from inside a worker.
    expect(chain).toEqual([1, 2, 3])
  } finally {
    await worker.terminate()
  }
})
