// SharedWorker cycle: the shared worker constructs itself. This is reported as
// an error, and building must terminate.
new SharedWorker(new URL('./shared-worker.js', import.meta.url)).port.start()
