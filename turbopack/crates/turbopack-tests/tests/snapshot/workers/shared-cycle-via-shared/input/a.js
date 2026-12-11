self.onconnect = (event) => {
  new SharedWorker(new URL('./b.js', import.meta.url)).port.start()
  event.ports[0].postMessage('a')
}
