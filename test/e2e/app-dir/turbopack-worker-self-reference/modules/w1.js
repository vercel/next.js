import { sharedValue } from '../app/shared'
import { workerOnlyValue } from './worker-only'

self.onmessage = (event) => {
  if (self.name === 'nested-module') {
    self.postMessage(`child:${sharedValue}:${workerOnlyValue}:${event.data}`)
    return
  }

  // Exercise the self-reference from a worker module outside the app route.
  // Webpack uses the name as the worker's chunk name, so keep it unique.
  const child = new Worker(new URL('./w1.js', import.meta.url), {
    name: 'nested-module',
  })
  child.onmessage = (reply) => {
    self.postMessage(
      `${reply.data}|parent:${sharedValue}:${workerOnlyValue}:via-worker1`
    )
    child.terminate()
  }
  child.postMessage(event.data)
}
