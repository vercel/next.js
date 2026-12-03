import { open } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import isError from '../../lib/is-error'
import { PHASE_DEVELOPMENT_SERVER } from '../../shared/lib/constants'

async function projectLogFile(directory: string) {
  const { default: loadConfig } = await import('../../server/config')
  const dir = resolve(directory)
  const config = await loadConfig(PHASE_DEVELOPMENT_SERVER, dir, {
    silent: true,
  })
  return join(dir, config.distDir, 'logs', 'next-development.log')
}

export async function browserWarningsCli(directory = '.', logFile?: string) {
  let file: string | undefined
  try {
    file =
      logFile === undefined ? await projectLogFile(directory) : resolve(logFile)
    console.log(JSON.stringify(await readBrowserWarnings(file), null, 2))
  } catch (err) {
    if (file && isError(err) && err.code === 'ENOENT') {
      console.error(
        `No development log found at ${file}. Start next dev with experimental.mcpServer enabled, or pass --log-file <path>.`
      )
    } else {
      console.error(isError(err) ? err.message : err)
    }
    process.exitCode = 1
  }
}

// Read only the tail: this is a snapshot of a running dev session.
const maxBytes = 256 * 1024
export async function readBrowserWarnings(file: string) {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const offset = Math.max(0, size - maxBytes)
    // Include the preceding byte so we can tell if the tail starts on a line boundary.
    const start = Math.max(0, offset - 1)
    const buffer = Buffer.alloc(size - start)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
    const lines = buffer
      .subarray(offset - start, bytesRead)
      .toString('utf8')
      .split('\n')
    if (offset > 0 && buffer[0] !== 0x0a) lines.shift()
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
          !['WARN', 'ERROR', 'ASSERT'].includes(row.level) ||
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
