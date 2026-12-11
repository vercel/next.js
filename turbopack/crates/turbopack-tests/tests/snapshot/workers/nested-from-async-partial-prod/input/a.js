import { shared } from './shared.js'

console.log(shared)
new Worker(new URL('./n.js', import.meta.url))
