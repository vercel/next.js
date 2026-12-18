const url = new URL('./worker.js', import.meta.url)
new SharedWorker(url, { name: 'shared' }).port.start()

// The same through the global object
new globalThis.SharedWorker(
  new globalThis.URL('./global-this-worker.js', import.meta.url),
  { name: 'global-this-shared' }
).port.start()
