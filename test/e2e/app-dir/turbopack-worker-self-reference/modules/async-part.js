import { asyncOnlyValue } from './async-only'

export function spawnNested(message) {
  return new Promise((resolve, reject) => {
    const child = new Worker(
      new URL('./async-nested-worker.js', import.meta.url)
    )
    child.onmessage = (event) => {
      resolve(`${event.data}:${asyncOnlyValue}`)
      child.terminate()
    }
    child.onerror = (event) => {
      reject(new Error(event.message))
      child.terminate()
    }
    child.postMessage(message)
  })
}
