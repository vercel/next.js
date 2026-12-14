import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// Put a shared-agent-note comment above each top-level <AgentsOnly> block.
// Add "source" to the comment on the one editable copy of each named note.
// A new destination can start with an empty block. Run this script with
// --write to fill or update the copies. By default it checks for drift.
const notePattern =
  /^\{\/\* shared-agent-note: ([a-z0-9]+(?:-[a-z0-9]+)*)( source)? \*\/\}\r?\n(?:\r?\n)*(^<AgentsOnly>\r?\n[\s\S]*?^<\/AgentsOnly>(?=\r?$))?/gm

const [mode, ...extra] = process.argv.slice(2)
if (extra.length || (mode !== undefined && mode !== '--write')) {
  throw new Error('Usage: node scripts/sync-agent-notes.mjs [--write]')
}

const docs = fileURLToPath(new URL('../docs/', import.meta.url))
const sources = new Map()
const pages = new Map()

for (const entry of readdirSync(docs, {
  recursive: true,
  withFileTypes: true,
})) {
  if (!entry.isFile() || !entry.name.endsWith('.mdx')) continue

  const path = join(entry.parentPath, entry.name)
  const content = readFileSync(path, 'utf8')
  for (const [, name, source, block] of content.matchAll(notePattern)) {
    if (!block) {
      throw new Error(
        `${relative(docs, path)}: expected <AgentsOnly> after the "${name}" comment`
      )
    }
    if (source) {
      if (sources.has(name)) {
        throw new Error(
          `${relative(docs, path)}: duplicate source for "${name}"`
        )
      }
      sources.set(name, block.replaceAll('\r\n', '\n'))
    } else {
      pages.set(path, content)
    }
  }
}

const updates = new Map()
for (const [path, content] of pages) {
  const updated = content.replace(notePattern, (match, name, source, block) => {
    if (source) return match

    const shared = sources.get(name)
    if (shared === undefined) {
      throw new Error(`${relative(docs, path)}: no source for "${name}"`)
    }

    const copy = match.includes('\r\n')
      ? shared.replaceAll('\n', '\r\n')
      : shared
    return match.slice(0, -block.length) + copy
  })
  if (updated !== content) updates.set(path, updated)
}

if (mode === '--write') {
  for (const [path, content] of updates) writeFileSync(path, content)
} else if (updates.size) {
  for (const path of updates.keys()) {
    console.error(`Stale agent note in docs/${relative(docs, path)}`)
  }
  console.error('Run node scripts/sync-agent-notes.mjs --write')
  process.exitCode = 1
}
