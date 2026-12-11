import { partialShared } from './partial-shared'

self.onmessage = async () => {
  const { spawnNested } = await import('./partial-a')
  spawnNested((reply) => self.postMessage(`w1:${partialShared}:${reply}`))
}
