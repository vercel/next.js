import { createRequire } from 'module'
import path from 'path'

const dir = path.dirname(createRequire(import.meta.url).resolve('./anchor.cjs'))

// The computed paths are absolute, so they don't depend on the directory that
// `require` was created for. Each file requires another file, which is only
// traced when the file is analyzed.
const require = createRequire(new URL('./sub/', import.meta.url))
require(path.join(dir, 'outside.cjs'))
require(path.join(dir, 'sub', 'inside.cjs'))
