import { createRequire } from 'module'
import { fileURLToPath } from 'url'

const require = createRequire(import.meta.url)

// The `%` in the directory name of this module is not an escape sequence.
require(fileURLToPath(new URL('./inner.cjs', import.meta.url)))
