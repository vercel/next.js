const fs = require('node:fs')
const path = require('node:path')

// Turbo restores cached outputs on top of existing files without deleting
// artifacts from a previous revision. Each producer records its file list
// outside dist so the uncached `build` step can prune stale files and empty
// directories after cache restores without staging or copying outputs.
function files(dir, { exclude = [], prefix = '' } = {}) {
  const result = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = prefix + entry.name
    if (entry.isDirectory()) {
      const dirPrefix = file + '/'
      if (exclude.includes(dirPrefix)) continue
      result.push(
        ...files(path.join(dir, entry.name), { exclude, prefix: dirPrefix })
      )
    } else {
      result.push(file)
    }
  }
  return result
}

function recordOutputs(dir, manifest, { exclude } = {}) {
  fs.mkdirSync('.next-build', { recursive: true })
  fs.writeFileSync(manifest, JSON.stringify(files(dir, { exclude }).sort()))
}

function pruneDir(dir, expected, prefix = '') {
  let remaining = 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    const file = prefix + entry.name
    if (entry.isDirectory()) {
      if (pruneDir(full, expected, file + '/') === 0) {
        fs.rmdirSync(full)
      } else {
        remaining++
      }
    } else if (!expected.has(file)) {
      fs.unlinkSync(full)
    } else {
      remaining++
    }
  }
  return remaining
}

function pruneDist() {
  const read = (manifest) => JSON.parse(fs.readFileSync(manifest, 'utf8'))
  const expected = new Set([
    ...read('.next-build/code.json'),
    ...read('.next-build/docs.json').map((file) => 'docs/' + file),
    ...read('.next-build/devtools.json').map(
      (file) => 'compiled/next-devtools/' + file
    ),
  ])
  pruneDir('dist', expected)
}

module.exports = { recordOutputs }

if (require.main === module) {
  if (!process.env.TURBO_HASH) {
    throw new Error(
      'Run `pnpm build` or `pnpm build --filter=next` instead of `pnpm --filter=next build`.'
    )
  }
  pruneDist()
}
