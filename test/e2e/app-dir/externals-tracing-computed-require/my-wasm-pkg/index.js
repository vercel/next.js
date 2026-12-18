import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

// The glue files are loaded through computed paths. Tracing has to evaluate these expressions to
// trace the glue files and the files they load.
const glue = require(
  fileURLToPath(new URL('./wasm/my_wasm.cjs', import.meta.url))
)
// `import.meta.dirname` requires Node.js 20.11.
const dirname = fileURLToPath(new URL('.', import.meta.url))
const other = require(path.join(dirname, 'wasm', 'other.cjs'))

export const sum = glue.add(1, 2)
export const wasmByteLength = glue.wasmByteLength
export const otherValue = other.value
