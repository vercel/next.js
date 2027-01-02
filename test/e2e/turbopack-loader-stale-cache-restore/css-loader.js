// Stateful CSS loader that caches compiled output per resource path and mtimeMs
// (matching the pattern in `@tailwindcss/turbopack` 4.3.3), while registering
// `app/page.tsx` as a dependency via `this.addDependency`.
//
// If Turbopack ever invokes this loader with stale `v1` source content after a
// persistent cache restore when `v2` is already on disk, the mtime-keyed cache
// will store the `v1` compilation under the `v2` mtime and a subsequent call
// with `v2` source content will return the `v1` output.
const fs = require('fs')
const path = require('path')

const compiled = new Map() // resourcePath -> { mtimeMs, css }

function extractVersion(text, pattern) {
  const match = String(text).match(pattern)
  return match ? match[1] : '?'
}

module.exports = function cssLoader(source) {
  const resourcePath = this.resourcePath
  const { mtimeMs } = fs.statSync(resourcePath)
  const disk = fs.readFileSync(resourcePath, 'utf8')

  const cached = compiled.get(resourcePath)
  const hit = cached !== undefined && cached.mtimeMs === mtimeMs
  let entry = cached
  if (!hit) {
    entry = { mtimeMs, css: String(source) }
    compiled.set(resourcePath, entry)
  }

  const pagePath = path.join(path.dirname(resourcePath), 'page.tsx')
  this.addDependency(pagePath)
  const pageContent = fs.readFileSync(pagePath, 'utf8')
  const pageVersion = extractVersion(pageContent, /data-version="(v\d+)"/)

  const output = `${entry.css}\n.repro-page { --repro-page: "${pageVersion}"; }\n`

  const traceDir = `${this.rootContext}.trace`
  fs.mkdirSync(traceDir, { recursive: true })
  fs.appendFileSync(
    path.join(traceDir, 'invocations.log'),
    JSON.stringify({
      pid: process.pid,
      inVersion: extractVersion(source, /--repro-stylesheet:\s*"(v\d+)"/),
      diskVersion: extractVersion(disk, /--repro-stylesheet:\s*"(v\d+)"/),
      outVersion: extractVersion(output, /--repro-stylesheet:\s*"(v\d+)"/),
      pageVersion,
      mtimeMs,
      cacheHit: hit,
      stale: String(source) !== disk,
    }) + '\n'
  )

  return output
}

