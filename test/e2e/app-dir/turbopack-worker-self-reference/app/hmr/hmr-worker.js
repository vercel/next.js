// A self-spawning worker whose nested instance lazily imports a worker-only
// module, so the worker's own chunk list changes while the page is subscribed
// to HMR updates. Errors are reported back so a failing test shows them.
self.onmessage = async (event) => {
  if (self.name === 'hmr-nested') {
    try {
      const { hmrWorkerValue } = await import('../../modules/hmr-worker-only')
      self.postMessage(`nested:${hmrWorkerValue}:${event.data}`)
    } catch (error) {
      self.postMessage(`nested error: ${error}`)
    }
    return
  }

  const child = new Worker(new URL('./hmr-worker.js', import.meta.url), {
    // Webpack uses the name as the worker's chunk name, so keep it unique.
    name: 'hmr-nested',
  })
  child.onmessage = (reply) => {
    self.postMessage(`${reply.data}|parent`)
    child.terminate()
  }
  child.onerror = (error) => {
    self.postMessage(`child error: ${error.message}`)
    child.terminate()
  }
  child.postMessage(event.data)
}
