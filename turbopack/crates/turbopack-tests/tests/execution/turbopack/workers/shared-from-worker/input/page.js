// The page and a web worker both run the same module that creates a
// SharedWorker. The shared worker must get the same chunk list in both
// contexts: a SharedWorker instance is identified by its URL, which carries
// the chunk list, so a creator-dependent chunk list would split the instance.
import { connectShared } from './make-shared.js'
import { dep } from './dep.js'

console.log(dep)
connectShared()
new Worker(new URL('./worker.js', import.meta.url), { name: 'worker' })
