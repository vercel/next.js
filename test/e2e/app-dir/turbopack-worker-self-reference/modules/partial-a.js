import { partialShared } from './partial-shared'

// Loaded asynchronously by both workers. Spawns the nested worker and passes
// its answer (or error) to `onReply`.
export function spawnNested(onReply) {
  const nested = new Worker(new URL('./partial-n.js', import.meta.url))
  nested.onmessage = (event) => onReply(`${partialShared}:${event.data}`)
  nested.onerror = (event) => onReply(`nested-error: ${event.message}`)
  nested.postMessage('ping')
}
