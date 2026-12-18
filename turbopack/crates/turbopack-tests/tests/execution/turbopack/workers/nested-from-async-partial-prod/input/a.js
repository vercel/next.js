import { shared } from './shared.js'

console.log(shared)
// Named after the worker that created it.
new Worker(new URL('./n.js', import.meta.url), { name: `n-from-${self.name}` })
