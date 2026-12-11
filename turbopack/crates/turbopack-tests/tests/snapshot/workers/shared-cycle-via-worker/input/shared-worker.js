self.onconnect = (event) => {
  new Worker(new URL('./worker.js', import.meta.url))
  event.ports[0].postMessage('connected')
}
