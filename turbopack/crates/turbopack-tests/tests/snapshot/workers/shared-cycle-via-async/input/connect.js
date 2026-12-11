export function connect() {
  new SharedWorker(new URL('./shared-worker.js', import.meta.url)).port.start()
}
