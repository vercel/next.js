import { open } from 'node:fs/promises'

// Read only the tail: this is a snapshot of a running dev session.
const maxBytes = 256 * 1024
export async function readBrowserWarnings(file: string) {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const offset = Math.max(0, size - maxBytes)
    const buffer = Buffer.alloc(size - offset)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n')
    if (offset) lines.shift()
    // A concurrent write can end in the middle of a JSON line.
    lines.pop()
    const warnings = new Map<
      string,
      { level: string; message: string; count: number }
    >()
    let browserEntries = 0
    let unreadableLines = 0
    for (const line of lines) {
      try {
        const row = JSON.parse(line)
        if (row.source !== 'Browser') continue
        browserEntries++
        if (
          !['WARN', 'ERROR'].includes(row.level) ||
          typeof row.message !== 'string'
        )
          continue
        const key = JSON.stringify([row.level, row.message])
        const prev = warnings.get(key)
        warnings.set(key, {
          level: row.level,
          message: row.message,
          count: (prev?.count ?? 0) + 1,
        })
      } catch {
        unreadableLines++
      }
    }
    return {
      truncated: offset > 0,
      browserEntries,
      unreadableLines,
      warnings: Array.from(warnings.values()),
    }
  } finally {
    await handle.close()
  }
}
