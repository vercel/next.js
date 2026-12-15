import { readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'

// Turbo can restore a different build on top of an existing export. Only
// include this build's hashed chunks and manifests when packaging Next.js.
const files = readdirSync('dist', { recursive: true })
  .filter(
    (file) => file !== '.files.json' && statSync(join('dist', file)).isFile()
  )
  .map((file) => file.split(sep).join('/'))
  .sort()
writeFileSync('dist/.files.json', JSON.stringify(files))
