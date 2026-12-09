// SharedWorker cycle through another shared worker: a.js constructs b.js,
// which constructs a.js again.
new SharedWorker(new URL('./a.js', import.meta.url)).port.start()
