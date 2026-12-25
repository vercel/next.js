// Not a SharedWorker cycle: worker.js imports the shared worker's module as a
// plain module, and only the page constructs the SharedWorker.
new SharedWorker(new URL('./shared-worker.js', import.meta.url), {
  name: 'shared',
}).port.start()
new Worker(new URL('./worker.js', import.meta.url), { name: 'worker' })
