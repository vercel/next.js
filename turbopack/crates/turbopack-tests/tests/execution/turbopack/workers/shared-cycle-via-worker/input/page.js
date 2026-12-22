// SharedWorker cycle through a dedicated worker: shared-worker.js starts
// worker.js, which constructs shared-worker.js again.
new SharedWorker(new URL('./shared-worker.js', import.meta.url)).port.start()
