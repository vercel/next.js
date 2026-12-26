import { createRequire } from 'module'
import url, { fileURLToPath } from 'url'
import * as nodeUrl from 'node:url'

const require = createRequire(import.meta.url)
const requiredUrl = require('node:url')

// Each glue file requires another file, which is only traced when the glue file is analyzed.
require(fileURLToPath(new URL('./named.cjs', import.meta.url)))
require(url.fileURLToPath(new URL('./default.cjs', import.meta.url)))
require(nodeUrl.fileURLToPath(new URL('./namespace.cjs', import.meta.url)))
require(requiredUrl.fileURLToPath(new URL('./required.cjs', import.meta.url)))
require(fileURLToPath(new URL('./encoded%20name.cjs', import.meta.url)))
// The trailing slash selects `lib/index.js` instead of `lib.js`.
require(fileURLToPath(new URL('./lib/', import.meta.url)))
// A module with a `%` in its path. `require()` takes a path, so it's not decoded.
require('./percent%41/inner.mjs')

// Not statically known.
require(fileURLToPath(new URL('./query.cjs?query', import.meta.url)))
require(fileURLToPath(new URL(process.env.NAME, import.meta.url)))

// Absolute URLs are not relative to this module.
try {
  require(
    fileURLToPath(
      new URL(
        'file:///ROOT/test/unit/file-url-to-path/absolute.cjs',
        import.meta.url
      )
    )
  )
} catch {}
try {
  require(
    fileURLToPath(
      new URL('/ROOT/test/unit/file-url-to-path/rooted.cjs', import.meta.url)
    )
  )
} catch {}
