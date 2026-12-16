const { Worker, isMainThread, parentPort } = require('node:worker_threads')
const path = require('path')

if (isMainThread) {
  it('should run a worker thread with separate file', async () => {
    const worker = new Worker(path.join(__dirname, 'worker.js'))

    const message = await new Promise((resolve, reject) => {
      worker.on('message', resolve)
      worker.on('error', reject)
      worker.on('exit', (code) => {
        if (code !== 0) {
          reject(new Error(`Worker stopped with exit code ${code}`))
        }
      })

      worker.postMessage('ping')
    })

    expect(message).toBe('pong')
    await worker.terminate()
  })

  it('should handle self-referencing worker (__filename)', async () => {
    const worker = new Worker(__filename)

    const message = await new Promise((resolve, reject) => {
      worker.on('message', resolve)
      worker.on('error', reject)
      worker.on('exit', (code) => {
        if (code !== 0) {
          reject(new Error(`Worker stopped with exit code ${code}`))
        }
      })

      worker.postMessage('self-ref-ping')
    })

    expect(message).toBe('self-ref-pong')
    await worker.terminate()
  })

  async function runDynamicWorker(workerType, args) {
    const worker = new Worker(`./${workerType}-worker.js`)

    try {
      return await new Promise((resolve, reject) => {
        worker.on('message', resolve)
        worker.on('error', reject)
        worker.on('exit', (code) => {
          if (code !== 0) {
            reject(new Error(`Worker stopped with exit code ${code}`))
          }
        })

        worker.postMessage(args)
      })
    } finally {
      await worker.terminate()
    }
  }

  it('should handle dynamic worker selection with pattern', async () => {
    const response = await runDynamicWorker('math', { a: 5, b: 3 })

    expect(response).toEqual({ type: 'math', result: 8 })
  })

  it('should handle another dynamic worker type', async () => {
    const response = await runDynamicWorker('string', { text: 'hello' })

    expect(response).toEqual({ type: 'string', result: 'HELLO' })
  })

  async function runDynamicDirnameWorker(workerType, args, concat) {
    const worker =
      concat === 'parent'
        ? new Worker(__dirname + '/../input/' + workerType + '-worker.js')
        : concat === 'dot'
          ? new Worker(__dirname + '/./' + workerType + '-worker.js')
          : concat === 'duplicate'
            ? new Worker(__dirname + '//' + workerType + '-worker.js')
            : concat
              ? new Worker(__dirname + '/' + workerType + '-worker.js')
              : new Worker(path.join(__dirname, `${workerType}-worker.js`))

    try {
      return await new Promise((resolve, reject) => {
        worker.on('message', resolve)
        worker.on('error', reject)
        worker.on('exit', (code) => {
          if (code !== 0) {
            reject(new Error(`Worker stopped with exit code ${code}`))
          }
        })

        worker.postMessage(args)
      })
    } finally {
      await worker.terminate()
    }
  }

  it('should handle dynamic worker selection with a path built from __dirname', async () => {
    expect(await runDynamicDirnameWorker('math', { a: 5, b: 3 })).toEqual({
      type: 'math',
      result: 8,
    })
    expect(await runDynamicDirnameWorker('string', { text: 'hello' })).toEqual({
      type: 'string',
      result: 'HELLO',
    })
  })

  it('should handle dynamic worker selection with a path concatenated to __dirname', async () => {
    expect(await runDynamicDirnameWorker('math', { a: 5, b: 3 }, true)).toEqual(
      { type: 'math', result: 8 }
    )
    expect(
      await runDynamicDirnameWorker('string', { text: 'hello' }, true)
    ).toEqual({ type: 'string', result: 'HELLO' })
  })

  it.each(['parent', 'dot', 'duplicate'])(
    'should handle dynamic worker selection with %s segments concatenated to __dirname',
    async (concat) => {
      expect(
        await runDynamicDirnameWorker('math', { a: 5, b: 3 }, concat)
      ).toEqual({ type: 'math', result: 8 })
      expect(
        await runDynamicDirnameWorker('string', { text: 'hello' }, concat)
      ).toEqual({ type: 'string', result: 'HELLO' })
    }
  )
} else {
  // Worker thread - handle self-referencing worker messages
  parentPort.on('message', (msg) => {
    if (msg === 'self-ref-ping') {
      parentPort.postMessage('self-ref-pong')
    }
  })
}
