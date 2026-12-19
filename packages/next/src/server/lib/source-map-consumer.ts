import path from 'path'
import {
  TraceMap,
  traceSegment,
} from 'next/dist/compiled/@jridgewell/trace-mapping'

/**
 * An original position. All fields are `null` if the generated position isn't
 * mapped to a source.
 * `line` is 1-based, `column` is 0-based.
 */
export type OriginalPosition =
  | { source: string; line: number; column: number; name: string | null }
  | { source: null; line: null; column: null; name: null }

/** Synchronous source map consumer used for all source map lookups in Next.js. */
export interface SourceMapConsumer {
  /**
   * Returns the original position of the mapping at or before the given
   * generated position (greatest lower bound).
   * @param position - `line` is 1-based, `column` is 0-based.
   */
  originalPositionFor(position: {
    line: number
    column: number
  }): OriginalPosition
  /**
   * Returns the content of an original source, as returned in
   * `OriginalPosition.source`, or `null` if the source map doesn't include it.
   */
  sourceContentFor(source: string): string | null
}

const UNMAPPED: OriginalPosition = {
  source: null,
  line: null,
  column: null,
  name: null,
}

/**
 * The fields of a source map this module relies on, after validation.
 * Other fields are passed through untouched.
 */
type ValidatedSourceMap =
  | {
      version: 3 | '3'
      sections: Array<{
        offset: { line: number; column: number }
        map: ValidatedSourceMap
      }>
    }
  | {
      version: 3 | '3'
      sourceRoot?: string | null
      sources: unknown[]
      sourcesContent?: unknown[]
      names?: unknown[]
      mappings: string
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isOffsetCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * Throws for payloads that aren't structurally valid source maps.
 * The mappings themselves are decoded lazily and aren't validated here.
 */
function validateSourceMap(
  payload: unknown
): asserts payload is ValidatedSourceMap {
  if (!isRecord(payload)) {
    throw new Error('Source map must be an object.')
  }
  // Like other consumers, accept the version as a string too.
  if (payload.version !== 3 && payload.version !== '3') {
    throw new Error(`Unsupported source map version: ${payload.version}`)
  }
  if ('sections' in payload) {
    if (!Array.isArray(payload.sections)) {
      throw new Error('Source map `sections` must be an array.')
    }
    let previous: { line: number; column: number } | undefined
    for (const section of payload.sections) {
      if (
        !isRecord(section) ||
        !isRecord(section.offset) ||
        !isOffsetCoordinate(section.offset.line) ||
        !isOffsetCoordinate(section.offset.column)
      ) {
        throw new Error(
          'Source map section must have a non-negative integer `offset`.'
        )
      }
      const offset = {
        line: section.offset.line,
        column: section.offset.column,
      }
      // Lookups binary-search the sections, so they must be ordered.
      if (
        previous !== undefined &&
        (offset.line < previous.line ||
          (offset.line === previous.line && offset.column < previous.column))
      ) {
        throw new Error('Source map section offsets must be ordered.')
      }
      previous = offset
      validateSourceMap(section.map)
    }
    return
  }
  if (typeof payload.mappings !== 'string') {
    throw new Error('Source map `mappings` must be a string.')
  }
  if (!Array.isArray(payload.sources)) {
    throw new Error('Source map `sources` must be an array.')
  }
  if (
    payload.sourceRoot !== undefined &&
    payload.sourceRoot !== null &&
    typeof payload.sourceRoot !== 'string'
  ) {
    throw new Error('Source map `sourceRoot` must be a string.')
  }
  for (const field of ['sourcesContent', 'names'] as const) {
    if (payload[field] !== undefined && !Array.isArray(payload[field])) {
      throw new Error(`Source map \`${field}\` must be an array.`)
    }
  }
}

const URL_SCHEME = /^[a-z][a-z\d+.-]*:/i

/**
 * Without a source map URL, `source-map` normalized relative sources (e.g.
 * `./a.js` to `a.js`) where trace-mapping keeps them as-is. Callers compare
 * returned sources against their own lists, so keep the former spelling.
 */
function normalizeRelativeSource(source: string): string {
  if (URL_SCHEME.test(source) || source.startsWith('/')) {
    return source
  }
  const normalized = path.posix.normalize(source)
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized
}

function createBasicSourceMapConsumer(
  payload: Extract<ValidatedSourceMap, { mappings: string }>,
  sourceMapURL: string | undefined
): SourceMapConsumer {
  const rawSources = payload.sources
  const map = new TraceMap(
    {
      version: 3,
      sourceRoot: payload.sourceRoot ?? undefined,
      // Non-string entries are never returned (see `originalPositionFor`), so
      // their placeholder resolution doesn't matter.
      sources: rawSources.map((source) =>
        typeof source === 'string' ? source : null
      ),
      names: [],
      mappings: payload.mappings,
    },
    sourceMapURL
  )
  const resolvedSources =
    sourceMapURL === undefined
      ? map.resolvedSources.map(normalizeRelativeSource)
      : map.resolvedSources
  const names = payload.names ?? []
  const sourcesContent = payload.sourcesContent ?? []

  return {
    originalPositionFor({ line, column }) {
      if (!(line >= 1) || !(column >= 0)) {
        return UNMAPPED
      }
      const segment = traceSegment(map, line - 1, column)
      // Segments with a single field don't map to a source.
      if (segment === null || segment.length === 1) {
        return UNMAPPED
      }
      const sourceIndex = segment[1]
      // A `null` entry in `sources` or an out-of-range index means the
      // position has no usable source. Resolving it would yield a bogus URL.
      if (typeof rawSources[sourceIndex] !== 'string') {
        return UNMAPPED
      }
      const name = segment.length === 5 ? names[segment[4]] : undefined
      return {
        source: resolvedSources[sourceIndex],
        line: segment[2] + 1,
        column: segment[3],
        name: typeof name === 'string' ? name : null,
      }
    },
    sourceContentFor(source) {
      let index = resolvedSources.indexOf(source)
      if (index === -1 || typeof rawSources[index] !== 'string') {
        index = rawSources.indexOf(source)
      }
      const content = index === -1 ? undefined : sourcesContent[index]
      return typeof content === 'string' ? content : null
    },
  }
}

function createIndexSourceMapConsumer(
  sections: Extract<ValidatedSourceMap, { sections: unknown }>['sections'],
  sourceMapURL: string | undefined
): SourceMapConsumer {
  // Section consumers are created lazily: a lookup only needs one section.
  const consumers: Array<SourceMapConsumer | undefined> = []
  function getSectionConsumer(index: number): SourceMapConsumer {
    let consumer = consumers[index]
    if (consumer === undefined) {
      consumer = createValidatedSourceMapConsumer(
        sections[index].map,
        sourceMapURL
      )
      consumers[index] = consumer
    }
    return consumer
  }

  return {
    originalPositionFor({ line, column }) {
      const line0 = line - 1
      // Sections are sorted and don't overlap, so the applicable section is
      // the last one whose offset is at or before the position.
      // https://tc39.es/ecma426/#sec-index-source-map
      let low = 0
      let high = sections.length - 1
      let found = -1
      while (low <= high) {
        const middle = (low + high) >>> 1
        const offset = sections[middle].offset
        if (
          offset.line < line0 ||
          (offset.line === line0 && offset.column <= column)
        ) {
          found = middle
          low = middle + 1
        } else {
          high = middle - 1
        }
      }
      if (found === -1) {
        return UNMAPPED
      }
      const offset = sections[found].offset
      return getSectionConsumer(found).originalPositionFor({
        line: line0 - offset.line + 1,
        // The column offset only applies to the section's first line.
        column: line0 === offset.line ? column - offset.column : column,
      })
    },
    sourceContentFor(source) {
      for (let index = 0; index < sections.length; index++) {
        const content = getSectionConsumer(index).sourceContentFor(source)
        if (content !== null) {
          return content
        }
      }
      return null
    },
  }
}

function createValidatedSourceMapConsumer(
  payload: ValidatedSourceMap,
  sourceMapURL: string | undefined
): SourceMapConsumer {
  return 'sections' in payload
    ? createIndexSourceMapConsumer(payload.sections, sourceMapURL)
    : createBasicSourceMapConsumer(payload, sourceMapURL)
}

/**
 * Creates a synchronous consumer for a basic or index source map.
 * Throws if the payload isn't a structurally valid source map.
 * @param payload - The parsed source map, or its JSON.
 * @param sourceMapURL - URL of the source map, used to resolve relative `sources`.
 */
export function createSourceMapConsumer(
  payload: unknown,
  sourceMapURL?: string
): SourceMapConsumer {
  const parsed: unknown =
    typeof payload === 'string' ? JSON.parse(payload) : payload
  validateSourceMap(parsed)
  return createValidatedSourceMapConsumer(parsed, sourceMapURL)
}
