import * as fs from 'fs'
import * as path from 'path'
import type { Rule } from 'eslint'

export const DEFAULT_PAGE_EXTENSIONS = ['tsx', 'ts', 'jsx', 'js']

const CONFIG_FILES = [
  'next.config.js',
  'next.config.mjs',
  'next.config.ts',
  'next.config.mts',
]

const configCache = new Map<
  string,
  { mtimeMs: number; pageExtensions: string[] | undefined }
>()

export function normalizePageExtensions(
  extensions: unknown
): string[] | undefined {
  const list = typeof extensions === 'string' ? [extensions] : extensions
  if (!Array.isArray(list)) {
    return undefined
  }

  const normalized = Array.from(
    new Set(
      list
        .filter((ext): ext is string => typeof ext === 'string')
        .map((ext) => ext.trim().replace(/^\.+/, ''))
        .filter(Boolean)
    )
  )

  return normalized.length > 0 ? normalized : undefined
}

function parseStringArrayBody(body: string): string[] | undefined {
  const trimmed = body.trim()
  if (!trimmed) {
    return undefined
  }

  const values: string[] = []
  let index = 0
  let expectValue = true

  while (index < trimmed.length) {
    while (index < trimmed.length && /\s/.test(trimmed[index])) {
      index++
    }
    if (index >= trimmed.length) {
      break
    }

    if (expectValue) {
      const quote = trimmed[index]
      if (quote !== "'" && quote !== '"' && quote !== '`') {
        return undefined
      }
      index++
      let value = ''
      let closed = false
      while (index < trimmed.length) {
        const ch = trimmed[index]
        if (ch === '\\') {
          if (index + 1 >= trimmed.length) {
            return undefined
          }
          value += trimmed[index + 1]
          index += 2
          continue
        }
        if (quote === '`' && ch === '$' && trimmed[index + 1] === '{') {
          return undefined
        }
        if (ch === quote) {
          closed = true
          index++
          break
        }
        value += ch
        index++
      }
      if (!closed) {
        return undefined
      }
      values.push(value)
      expectValue = false
    } else {
      if (trimmed[index] !== ',') {
        return undefined
      }
      index++
      expectValue = true
    }
  }

  return normalizePageExtensions(values)
}

function extractPageExtensionsFromSource(source: string): string[] | undefined {
  // Keep quoted text in one token so strings cannot look like config properties.
  const tokens = source
    .match(
      /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[\w$]+|[^\s]/g
    )
    ?.filter((token) => !token.startsWith('//') && !token.startsWith('/*'))
  if (!tokens) return undefined

  const properties = tokens.flatMap((token, index) =>
    (token === 'pageExtensions' ||
      token === "'pageExtensions'" ||
      token === '"pageExtensions"') &&
    (tokens[index - 1] === '{' || tokens[index - 1] === ',') &&
    tokens[index + 1] === ':'
      ? [index]
      : []
  )
  if (properties.length !== 1) return undefined

  const start = properties[0] + 2
  if (tokens[start] !== '[') return undefined
  const end = tokens.indexOf(']', start + 1)
  if (end === -1 || ![',', '}'].includes(tokens[end + 1])) return undefined

  return parseStringArrayBody(tokens.slice(start + 1, end).join(' '))
}

function tryRequirePageExtensions(configPath: string): {
  resolved: boolean
  pageExtensions: string[] | undefined
} {
  try {
    const resolvedPath = require.resolve(configPath)
    if (require.cache[resolvedPath]) {
      delete require.cache[resolvedPath]
    }
    const loaded = require(resolvedPath)
    let configObj = loaded?.default ?? loaded

    if (typeof configObj === 'function') {
      const result = configObj('phase-production-build', {
        defaultConfig: { pageExtensions: [...DEFAULT_PAGE_EXTENSIONS] },
      })
      if (result && typeof result.then === 'function') {
        result.catch(() => {})
        return { resolved: false, pageExtensions: undefined }
      }
      configObj = result
    }

    if (configObj && typeof configObj === 'object') {
      return {
        resolved: true,
        pageExtensions: normalizePageExtensions(configObj.pageExtensions),
      }
    }
  } catch {
    // Fall back to static extraction when require fails (e.g. ESM or TS configs).
  }

  return { resolved: false, pageExtensions: undefined }
}

function readPageExtensionsFromConfigFile(
  configPath: string
): string[] | undefined {
  let stat: fs.Stats
  try {
    stat = fs.statSync(configPath)
  } catch {
    return undefined
  }

  const cached = configCache.get(configPath)
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return cached.pageExtensions
  }

  let pageExtensions: string[] | undefined
  const required = tryRequirePageExtensions(configPath)

  if (required.resolved) {
    pageExtensions = required.pageExtensions
  } else {
    try {
      const source = fs.readFileSync(configPath, 'utf8')
      pageExtensions = extractPageExtensionsFromSource(source)
    } catch {
      pageExtensions = undefined
    }
  }

  configCache.set(configPath, { mtimeMs: stat.mtimeMs, pageExtensions })
  return pageExtensions
}

export function getSettingsPageExtensions(
  context: Rule.RuleContext
): string[] | undefined {
  const nextSettings = (context.settings?.next || {}) as {
    pageExtensions?: string | string[]
  }
  return normalizePageExtensions(nextSettings.pageExtensions)
}

export function getPageExtensionsFromDirs(
  dirs: string[]
): string[] | undefined {
  for (const dir of dirs) {
    for (const configFile of CONFIG_FILES) {
      const configPath = path.resolve(dir, configFile)
      if (fs.existsSync(configPath)) {
        return readPageExtensionsFromConfigFile(configPath)
      }
    }
  }
  return undefined
}
