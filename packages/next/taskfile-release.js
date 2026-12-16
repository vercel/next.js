const fs = require('node:fs')
const path = require('node:path')

// Turbo restores files over the previous tree. A cached revision that predates
// a file must not ship that file when switching back to it. Keep the inventory
// outside dist so it is never published, and use portable names in remote cache.
function files(dir, prefix = '') {
  const result = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = prefix + entry.name
    if (entry.isDirectory()) {
      result.push(...files(path.join(dir, entry.name), file + '/'))
    } else {
      result.push(file)
    }
  }
  return result
}

function recordOutputs(dir, manifest) {
  fs.mkdirSync('.next-build', { recursive: true })
  fs.writeFileSync(manifest, JSON.stringify(files(dir).sort()))
}

function copyOutputs(from, to, manifest) {
  const pending = new Set(JSON.parse(fs.readFileSync(manifest, 'utf8')))
  for (const file of files(from)) {
    if (!pending.delete(file)) continue
    const dest = path.join(to, file)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(path.join(from, file), dest)
  }
  if (pending.size)
    throw new Error(`Missing outputs in ${from}: ${[...pending].join(', ')}`)
}

const analyzer = '../../apps/bundle-analyzer/dist'

function assemble({ standalone = false } = {}) {
  const code = new Set(
    JSON.parse(fs.readFileSync('.next-build/code.json', 'utf8'))
  )
  for (const file of files('dist')) {
    if (!code.has(file)) fs.unlinkSync(path.join('dist', file))
  }

  copyOutputs('.next-build/docs', 'dist/docs', '.next-build/docs.json')
  copyOutputs(
    '.next-build/devtools',
    'dist/compiled/next-devtools',
    '.next-build/devtools.json'
  )
  const manifest = path.join(analyzer, '.files.json')
  if (standalone && !fs.existsSync(manifest)) {
    // Direct builds may have no analyzer or an older export without a manifest.
    if (fs.existsSync(analyzer)) {
      fs.cpSync(analyzer, 'dist/bundle-analyzer', { recursive: true })
    }
  } else {
    copyOutputs(analyzer, 'dist/bundle-analyzer', manifest)
  }
  for (const name of ['@next/polyfill-module', '@next/polyfill-nomodule']) {
    const file = require.resolve(name)
    fs.copyFileSync(
      file,
      path.join('dist/build/polyfills', path.basename(file))
    )
  }
}

module.exports = { assemble, recordOutputs }

if (require.main === module) {
  if (
    process.env.TURBO_HASH &&
    fs.existsSync('.next-build/code.json') &&
    fs.existsSync('.next-build/docs.json') &&
    fs.existsSync('.next-build/devtools.json') &&
    fs.existsSync('dist/bin/next')
  ) {
    assemble()
  } else {
    // A direct package build has no Turbo prerequisites.
    require('node:child_process').execFileSync(
      process.execPath,
      [require.resolve('taskr/cli'), 'release'],
      { stdio: 'inherit' }
    )
  }
}
