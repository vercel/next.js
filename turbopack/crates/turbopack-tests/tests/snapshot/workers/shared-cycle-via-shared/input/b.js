self.onconnect = (event) => {
  new SharedWorker(new URL('./a.js', import.meta.url)).port.start()
  event.ports[0].postMessage('b')
}
