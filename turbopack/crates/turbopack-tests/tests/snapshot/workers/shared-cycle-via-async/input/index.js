// SharedWorker cycle through an async chunk: shared-worker.js imports
// connect.js lazily, which constructs shared-worker.js again.
new SharedWorker(new URL('./shared-worker.js', import.meta.url)).port.start()
