import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

// Like wasm-pack output for Node.js, the glue code is CommonJS in an ESM package. It's only loaded
// as CommonJS because of the `package.json` next to it.
const glue = require(
  fileURLToPath(new URL('../wasm/my_wasm.js', import.meta.url))
)

export const sum = glue.add(1, 2)
