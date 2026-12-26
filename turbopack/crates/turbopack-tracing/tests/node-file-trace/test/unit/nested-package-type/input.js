import { readdirSync, readFileSync } from 'fs'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'

const require = createRequire(import.meta.url)

// Only loaded as CommonJS because of `./wasm/package.json`.
require(fileURLToPath(new URL('./wasm/glue.js', import.meta.url)))
// `.cjs` and non-JavaScript files don't depend on the closest `package.json`.
require(fileURLToPath(new URL('./other/glue.cjs', import.meta.url)))
readFileSync(new URL('./data/file.txt', import.meta.url))
// The closest `package.json` is the one next to this file.
await import(fileURLToPath(new URL('./plain/glue.js', import.meta.url)))
// `.js` files that are traced as plain files in other ways.
readFileSync('./read/data.js')
readdirSync('./scoped/dir')
// The closest `package.json` of the real path is used.
require(fileURLToPath(new URL('./linked/glue.js', import.meta.url)))
// The closest `package.json` can be a symlink itself.
require(fileURLToPath(new URL('./linked-scope/glue.js', import.meta.url)))
// Files that don't exist don't need a `package.json`.
try {
  require(fileURLToPath(new URL('./missing/glue.js', import.meta.url)))
} catch {}
