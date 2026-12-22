import { types as utilTypes } from 'util'

export type PlainEncodedCacheKey = {
  readonly encoded: string
  readonly needsRevive: boolean
}

// Characters that require JSON string escaping (quotes, backslash, ASCII
// control chars, and UTF-16 surrogates where lone surrogates must be escaped).
// eslint-disable-next-line no-control-regex
const NEEDS_JSON_ESCAPE_RE = /["\\\x00-\x1f\ud800-\udfff]/

function quoteJsonString(value: string): string {
  return NEEDS_JSON_ESCAPE_RE.test(value) ? JSON.stringify(value) : `"${value}"`
}

/**
 * Fast-path encoder for `"use cache"` cache key parts (`[id, args, implPart]`)
 * that produces the exact byte-for-byte wire format of React Flight's
 * `encodeReply(cacheKeyParts, { temporaryReferences })` when every value in
 * the tree is plain JSON or `undefined`.
 *
 * Returns `null` on any non-plain value (Promises/thenables, React elements,
 * `Date`, `Map`, `Set`, binary data, functions, symbols, bigints, non-finite
 * numbers, `-0`, `Object.create(null)`, class instances, Proxies, custom
 * iterables, `toJSON` hooks, `__proto__` keys, shared object references, or
 * cycles) so the caller falls back to `encodeReply`.
 */
export function tryEncodePlainCacheKeyParts<T extends readonly unknown[]>(
  cacheKeyParts: T
): PlainEncodedCacheKey | null {
  const seen = new Set<object>()
  let needsRevive = false

  function encodeValue(value: unknown): string | null {
    if (value === null) {
      return 'null'
    }

    switch (typeof value) {
      case 'string': {
        if (value.length > 0 && value.charCodeAt(0) === 36 /* '$' */) {
          needsRevive = true
          return quoteJsonString('$' + value)
        }
        return quoteJsonString(value)
      }
      case 'number': {
        // React's encodeReply encodes NaN, ±Infinity, and -0 as "$NaN", etc.
        if (!Number.isFinite(value) || (value === 0 && 1 / value < 0)) {
          return null
        }
        return String(value)
      }
      case 'boolean': {
        return value ? 'true' : 'false'
      }
      case 'undefined': {
        needsRevive = true
        return '"$undefined"'
      }
      case 'object': {
        if (utilTypes.isProxy(value) || seen.has(value)) {
          return null
        }
        seen.add(value)

        if (Array.isArray(value)) {
          if (Object.getPrototypeOf(value) !== Array.prototype) {
            return null
          }
          if ('$$typeof' in value || 'then' in value || 'toJSON' in value) {
            return null
          }

          const len = value.length
          let out = '['
          for (let i = 0; i < len; i++) {
            if (i > 0) {
              out += ','
            }
            const encodedItem = encodeValue(value[i])
            if (encodedItem === null) {
              return null
            }
            out += encodedItem
          }
          return out + ']'
        }

        // React's encodeReply treats Object.create(null) and class instances as
        // temporary references ("$T"), not plain JSON objects.
        if (Object.getPrototypeOf(value) !== Object.prototype) {
          return null
        }
        if (
          '$$typeof' in value ||
          'then' in value ||
          'toJSON' in value ||
          Symbol.iterator in value ||
          Symbol.asyncIterator in value
        ) {
          return null
        }

        const record = value as Record<string, unknown>
        let out = '{'
        let first = true
        for (const key in record) {
          if (!Object.hasOwn(record, key)) {
            continue
          }
          // Avoid prototype mutation edge cases during in-place revival.
          if (key === '__proto__') {
            return null
          }
          const encodedItem = encodeValue(record[key])
          if (encodedItem === null) {
            return null
          }
          if (!first) {
            out += ','
          }
          first = false
          out += quoteJsonString(key) + ':' + encodedItem
        }
        return out + '}'
      }
      default:
        return null
    }
  }

  const encoded = encodeValue(cacheKeyParts)
  if (encoded === null) {
    return null
  }
  return { encoded, needsRevive }
}

function revivePlainValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value === '$undefined') {
      return undefined
    }
    if (value.length > 0 && value.charCodeAt(0) === 36 /* '$' */) {
      return value.slice(1)
    }
    return value
  }
  if (value !== null && typeof value === 'object') {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i]
        if (typeof item === 'string') {
          if (item === '$undefined') {
            value[i] = undefined
          } else if (item.length > 0 && item.charCodeAt(0) === 36 /* '$' */) {
            value[i] = item.slice(1)
          }
        } else if (item !== null && typeof item === 'object') {
          revivePlainValue(item)
        }
      }
    } else {
      const record = value as Record<string, unknown>
      for (const key in record) {
        if (!Object.hasOwn(record, key)) {
          continue
        }
        const item = record[key]
        if (typeof item === 'string') {
          if (item === '$undefined') {
            record[key] = undefined
          } else if (item.length > 0 && item.charCodeAt(0) === 36 /* '$' */) {
            record[key] = item.slice(1)
          }
        } else if (item !== null && typeof item === 'object') {
          revivePlainValue(item)
        }
      }
    }
  }
  return value
}

/**
 * Decodes a string produced by `tryEncodePlainCacheKeyParts`, returning a fresh
 * mutation-isolated copy identical to `decodeReply`.
 */
export function decodePlainCacheKeyParts<T>(plainKey: PlainEncodedCacheKey): T {
  const parsed: unknown = JSON.parse(plainKey.encoded)
  return (plainKey.needsRevive ? revivePlainValue(parsed) : parsed) as T
}
