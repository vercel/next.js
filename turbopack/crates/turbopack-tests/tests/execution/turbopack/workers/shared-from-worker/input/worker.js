// `dep.js` is available in this worker's chunk group, so a SharedWorker loader
// that inherited this group's availability would prune it.
import { connectShared } from './make-shared.js'
import { dep } from './dep.js'

console.log(dep)
connectShared()
