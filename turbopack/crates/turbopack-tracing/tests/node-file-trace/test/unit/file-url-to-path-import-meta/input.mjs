import { createRequire } from 'module'
import path from 'path'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const require = createRequire(import.meta.url)

// Each file requires another file, which is only traced when the file is analyzed.
require(path.join(__dirname, 'dirname.cjs'))
require(path.join(__filename, '..', 'filename.cjs'))
require(path.join(path.dirname(fileURLToPath(import.meta.url)), 'inline.cjs'))
