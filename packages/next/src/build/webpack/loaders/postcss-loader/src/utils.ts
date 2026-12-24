import type { SourceMap } from 'postcss'
import path from 'path'

const IS_NATIVE_WIN32_PATH = /^[a-z]:[/\\]|^\\\\/i
const ABSOLUTE_SCHEME = /^[a-z0-9+\-.]+:/i

function getURLType(source: string) {
  if (source[0] === '/') {
    if (source[1] === '/') {
      return 'scheme-relative'
    }

    return 'path-absolute'
  }

  if (IS_NATIVE_WIN32_PATH.test(source)) {
    return 'path-absolute'
  }

  return ABSOLUTE_SCHEME.test(source) ? 'absolute' : 'path-relative'
}

function normalizeSourceMap(
  map:
    | string
    | {
        file?: string
        sourceRoot?: string
        sources?: string[]
        version?: string | number
        names?: string[]
        mappings?: string
        sourcesContent?: string[]
      },
  resourceContext: string
): {
  file?: string
  sourceRoot?: string
  sources?: string[]
  version?: string | number
  names?: string[]
  mappings?: string
  sourcesContent?: string[]
} {
  let newMap: {
    file?: string
    sourceRoot?: string
    sources?: string[]
    version?: string | number
    names?: string[]
    mappings?: string
    sourcesContent?: string[]
  } = typeof map === 'string' ? JSON.parse(map) : map

  delete newMap.file

  const { sourceRoot } = newMap

  delete newMap.sourceRoot

  if (newMap.sources) {
    newMap.sources = newMap.sources.map((source: string) => {
      const sourceType = getURLType(source)

      // Do no touch `scheme-relative` and `absolute` URLs
      if (sourceType === 'path-relative' || sourceType === 'path-absolute') {
        const absoluteSource =
          sourceType === 'path-relative' && sourceRoot
            ? path.resolve(sourceRoot, path.normalize(source))
            : path.normalize(source)

        return path.relative(resourceContext, absoluteSource)
      }

      return source
    })
  }

  return newMap
}

function normalizeSourceMapAfterPostcss(
  map: ReturnType<SourceMap['toJSON']>,
  resourceContext: string
): ReturnType<SourceMap['toJSON']> {
  const newMap = map

  // result.map.file is an optional property that provides the output filename.
  // Since we don't know the final filename in the webpack build chain yet, it makes no sense to have it.
  delete newMap.file

  newMap.sourceRoot = ''

  newMap.sources = newMap.sources.map((source: string) => {
    if (source.startsWith('<')) {
      return source
    }

    const sourceType = getURLType(source)

    // Do no touch `scheme-relative`, `path-absolute` and `absolute` types
    if (sourceType === 'path-relative') {
      return path.resolve(resourceContext, source)
    }

    return source
  })

  return newMap
}

export { normalizeSourceMap, normalizeSourceMapAfterPostcss }
