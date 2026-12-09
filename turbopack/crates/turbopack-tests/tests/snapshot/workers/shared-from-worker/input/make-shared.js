export function connectShared() {
  const shared = new SharedWorker(
    new URL('./shared-worker.js', import.meta.url)
  )
  shared.port.start()
  return shared
}
