import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

// Bundled code keeps its current handling of computed glue paths. Only file tracing evaluates
// `fileURLToPath()`.
const require = createRequire(import.meta.url)
console.log(require(fileURLToPath(new URL('./glue.cjs', import.meta.url))))
console.log(require(path.join(import.meta.dirname, 'glue.cjs')))
