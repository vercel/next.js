// A SharedWorker whose script constructs itself. Turbopack reports this cycle
// as an error.
self.onconnect = (event) => {
  if (typeof SharedWorker === 'function') {
    new SharedWorker(new URL('./shared-self.js', import.meta.url), {
      name: 'shared-self',
    }).port.start()
  }
  event.ports[0].postMessage('connected')
}
