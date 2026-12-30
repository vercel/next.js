self.onconnect = (event) => {
  // Connect to (or start) the same shared worker from inside itself.
  new SharedWorker(new URL('./shared-worker.js', import.meta.url)).port.start()
  event.ports[0].postMessage('connected')
}
