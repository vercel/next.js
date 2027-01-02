const { execFile } = require('node:child_process')
const {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { promisify } = require('node:util')

const exec = promisify(execFile)
const maxBuffer = 16 * 1024 * 1024
const metadataFormat = '%p\\0%C@\\0'
let prefetched

async function scanToFile(roots) {
  const directory = mkdtempSync(join(tmpdir(), 'storm-jest-haste-'))
  try {
    const file = join(directory, 'files')
    // A file lets find finish while Jest is loading modules synchronously.
    // With a pipe, find blocks once the pipe fills and Node cannot drain it.
    await exec(
      'find',
      ['-P', ...roots, '-type', 'f', '-fprintf', file, metadataFormat],
      { maxBuffer }
    )
    if (statSync(file).size <= maxBuffer) return readFileSync(file, 'utf8')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

exports.prefetchHasteScan = function (roots, cacheDirectory) {
  if (prefetched) return
  try {
    if (
      !readdirSync(cacheDirectory).some((file) =>
        file.endsWith('.storm-snapshot-v1')
      )
    ) {
      return
    }
  } catch {
    return
  }
  prefetched = {
    roots,
    output: scanToFile(roots).catch(() => undefined),
  }
}

exports.scanHasteFiles = async function (roots) {
  if (
    prefetched &&
    roots.length === prefetched.roots.length &&
    roots.every((root, index) => root === prefetched.roots[index])
  ) {
    const { output } = prefetched
    prefetched = undefined
    const files = await output
    if (files !== undefined) return files
  }

  const { stdout } = await exec(
    'find',
    ['-P', ...roots, '-type', 'f', '-printf', metadataFormat],
    { maxBuffer }
  )
  return stdout
}
