const url = new URL('./worker.js', import.meta.url)
new SharedWorker(url, { name: 'shared' }).port.start()
