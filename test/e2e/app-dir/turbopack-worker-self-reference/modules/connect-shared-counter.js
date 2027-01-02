export function connectSharedCounter(onMessage) {
  const shared = new SharedWorker(
    new URL('./shared-counter.js', import.meta.url),
    { name: 'counter' }
  )
  shared.port.onmessage = (event) => onMessage(event.data)
  shared.port.start()
  return shared
}
