import { partialShared } from './partial-shared'
import { w2OnlyValue } from './partial-w2-only'

self.onmessage = async () => {
  const { spawnNested } = await import('./partial-a')
  spawnNested((reply) =>
    self.postMessage(`w2:${partialShared}:${w2OnlyValue}:${reply}`)
  )
}
