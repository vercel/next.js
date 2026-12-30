import { asyncOnly } from './async-only.js'

export function spawnNested() {
  console.log(asyncOnly)
  return new Worker(new URL('./nested-worker.js', import.meta.url), {
    name: 'nested',
  })
}
