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

function pruneDir(dir, expected, { exclude = [], prefix = '' } = {}) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    if (err && err.code === 'ENOENT') return 0
    throw err
  }
  let remaining = 0
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const file = prefix + entry.name
    if (entry.isDirectory()) {
      const dirPrefix = file + '/'
      if (exclude.includes(dirPrefix)) {
        remaining++
        continue
      }
      if (pruneDir(full, expected, { exclude, prefix: dirPrefix }) === 0) {
        try {
          fs.rmdirSync(full)
        } catch (err) {
          if (!err || err.code !== 'ENOENT') throw err
        }
      } else {
        remaining++
      }
    } else if (!expected.has(file)) {
      try {
        fs.unlinkSync(full)
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err
      }
    } else {
      remaining++
    }
  }
  return remaining
}

const VALID_TARGETS = new Set(['code', 'docs', 'devtools'])

function pruneDist(targets = ['code', 'docs', 'devtools'], rootDir = '.') {
  for (const target of targets) {
    if (!VALID_TARGETS.has(target)) {
      throw new Error(`Unknown next build prune target: ${target}`)
    }
  }
  const read = (manifest) =>
    JSON.parse(fs.readFileSync(path.join(rootDir, manifest), 'utf8'))
  const selected = new Set(targets)
  if (selected.has('code')) {
    const expected = new Set(read('.next-build/code.json'))
    const exclude = []
    if (selected.has('docs')) {
      for (const file of read('.next-build/docs.json')) {
        expected.add('docs/' + file)
      }
    } else {
      exclude.push('docs/')
    }
    if (selected.has('devtools')) {
      for (const file of read('.next-build/devtools.json')) {
        expected.add('compiled/next-devtools/' + file)
      }
    } else {
      exclude.push('compiled/next-devtools/')
    }
    const distDir = path.join(rootDir, 'dist')
    if (fs.existsSync(distDir)) {
      pruneDir(distDir, expected, { exclude })
    }
    return
  }
  if (selected.has('docs')) {
    const docsDir = path.join(rootDir, 'dist/docs')
    if (fs.existsSync(docsDir)) {
      pruneDir(docsDir, new Set(read('.next-build/docs.json')))
    }
  }
  if (selected.has('devtools')) {
    const devtoolsDir = path.join(rootDir, 'dist/compiled/next-devtools')
    if (fs.existsSync(devtoolsDir)) {
      pruneDir(devtoolsDir, new Set(read('.next-build/devtools.json')))
    }
  }
}

module.exports = { pruneDist, recordOutputs }

if (require.main === module) {
  if (!process.env.TURBO_HASH) {
    throw new Error(
      'Run `pnpm build` or `pnpm build --filter=next` instead of `pnpm --filter=next build`.'
    )
  }
  const targets = process.argv.slice(2)
  pruneDist(targets.length > 0 ? targets : undefined)
}
