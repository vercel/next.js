import type { SourceMap } from 'module'
import { LRUCache } from './lru-cache'

function noSourceMap(): SourceMap | undefined {
  return undefined
}

// Edge runtime does not implement `module`
const findSourceMap =
  process.env.NEXT_RUNTIME === 'edge'
    ? noSourceMap
    : (require('module') as typeof import('module')).findSourceMap

// Edge runtime does not implement `inspector`
const isInspectorActive: () => boolean =
  process.env.NEXT_RUNTIME === 'edge'
    ? () => false
    : (() => {
        const inspector = require('inspector') as typeof import('inspector')
        return () => inspector.url() !== undefined
      })()

/**
 * https://tc39.es/source-map/#index-map
 */
interface IndexSourceMapSection {
  offset: {
    line: number
    column: number
  }
  map: BasicSourceMapPayload
}

// TODO(veil): Upstream types
/** https://tc39.es/ecma426/#sec-index-source-map */
interface IndexSourceMap {
  version: number
  file: string
  sections: IndexSourceMapSection[]
}

/** https://tc39.es/ecma426/#sec-source-map-format */
export interface BasicSourceMapPayload {
  version: number
  // TODO: Move to https://github.com/jridgewell/sourcemaps which is actively maintained
  /** WARNING: `file` is optional. */
  file: string
  sourceRoot?: string
  // TODO: Move to https://github.com/jridgewell/sourcemaps which is actively maintained
  /** WARNING: `sources[number]` can be `null`. */
  sources: Array<string>
  names: Array<string>
  mappings: string
  ignoreList?: number[]
}

export type ModernSourceMapPayload = BasicSourceMapPayload | IndexSourceMap

// `SourceMap#payload` deep-clones the payload on every access — expensive
// for large chunk maps — so the clone is shared per `SourceMap` instance,
// which Node.js memoizes per script.
const sourceMapPayloads = new WeakMap<SourceMap, ModernSourceMapPayload>()

/**
 * Like `module.findSourceMap`, but returns the source map's payload without
 * cloning it on every call. Callers must not mutate the returned payload.
 * Throws like `module.findSourceMap` does on invalid source maps.
 */
export function findSourceMapPayload(
  sourceURL: string
): ModernSourceMapPayload | undefined {
  const sourceMap = findSourceMap(sourceURL)
  if (sourceMap === undefined) {
    return undefined
  }
  let payload = sourceMapPayloads.get(sourceMap)
  if (payload === undefined) {
    payload = sourceMap.payload as ModernSourceMapPayload
    sourceMapPayloads.set(sourceMap, payload)
  }
  return payload
}

export function sourceMapIgnoreListsEverything(
  sourceMap: BasicSourceMapPayload
): boolean {
  return (
    sourceMap.ignoreList !== undefined &&
    sourceMap.sources.length === sourceMap.ignoreList.length
  )
}

/**
 * Finds the sourcemap payload applicable to a given frame.
 * Equal to the input unless an Index Source Map is used.
 * @param line0 - The line number of the frame, 0-based.
 * @param column0 - The column number of the frame, 0-based.
 */
export function findApplicableSourceMapPayload(
  line0: number,
  column0: number,
  payload: ModernSourceMapPayload
): BasicSourceMapPayload | undefined {
  if ('sections' in payload) {
    if (payload.sections.length === 0) {
      return undefined
    }

    // Sections must not overlap and must be sorted: https://tc39.es/source-map/#section-object
    // Therefore the last section that has an offset less than or equal to the frame is the applicable one.
    const sections = payload.sections
    let left = 0
    let right = sections.length - 1
    let result: IndexSourceMapSection | null = null

    while (left <= right) {
      // fast Math.floor
      const middle = ~~((left + right) / 2)
      const section = sections[middle]
      const offset = section.offset

      if (
        offset.line < line0 ||
        (offset.line === line0 && offset.column <= column0)
      ) {
        result = section
        left = middle + 1
      } else {
        right = middle - 1
      }
    }

    return result === null ? undefined : result.map
  } else {
    return payload
  }
}

const didWarnAboutInvalidSourceMapDEV = new Set<string>()

export function filterStackFrameDEV(
  sourceURL: string,
  functionName: string,
  line1: number,
  column1: number
): boolean {
  if (sourceURL === '') {
    // The default implementation filters out <anonymous> stack frames
    // but we want to retain them because current Server Components and
    // built-in Components in parent stacks don't have source location.
    // Filter out frames that show up in Promises to get good names in React's
    // Server Request track until we come up with a better heuristic.
    return functionName !== 'new Promise'
  }
  if (sourceURL.startsWith('node:') || sourceURL.includes('node_modules')) {
    return false
  }
  try {
    // Node.js loads source maps eagerly so this call is cheap.
    // TODO: ESM sourcemaps are O(1) but CommonJS sourcemaps are O(Number of CJS modules).
    // Make sure this doesn't adversely affect performance when CJS is used by Next.js.
    const payload = findSourceMapPayload(sourceURL)
    if (payload === undefined) {
      // No source map associated.
      return true
    }
    const sourceMapPayload = findApplicableSourceMapPayload(
      line1 - 1,
      column1 - 1,
      payload
    )
    if (sourceMapPayload === undefined) {
      // No source map section applicable to the frame.
      return true
    }
    return !sourceMapIgnoreListsEverything(sourceMapPayload)
  } catch (cause) {
    if (process.env.NODE_ENV !== 'production') {
      // TODO: Share cache with patch-error-inspect
      if (!didWarnAboutInvalidSourceMapDEV.has(sourceURL)) {
        didWarnAboutInvalidSourceMapDEV.add(sourceURL)
        // We should not log an actual error instance here because that will re-enter
        // this codepath during error inspection and could lead to infinite recursion.
        console.error(
          `${sourceURL}: Invalid source map. Only conformant source maps can be used to filter stack frames. Cause: ${cause}`
        )
      }
    }

    return true
  }
}

// `scriptNameOrSourceURL` is what React forwards from the stack frame: the
// script's `getScriptNameOrSourceURL()`, which for the server chunks we can
// map is an absolute filesystem path, not a URL. The returned value is the
// source map's URL (`file:` or `data:`).
type FindSourceMapURL = (scriptNameOrSourceURL: string) => string | null
// Find the URL of a source map using the bundler's API.
// Shared via `globalThis` because this module is compiled both into the server
// runtime bundles (which call `findSourceMapURLDEV`) and into `next/dist/server`
// (where the dev server registers the implementation), and each copy has its own
// module state.
const bundlerFindSourceMapURLSymbol = Symbol.for(
  'next.server.bundlerFindSourceMapURL'
)

export function setBundlerFindSourceMapURLImplementation(
  findSourceMapURLImplementation: FindSourceMapURL
): void {
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  ;(globalThis as any)[bundlerFindSourceMapURLSymbol] =
    findSourceMapURLImplementation
}

function bundlerFindSourceMapURL(scriptNameOrSourceURL: string): string | null {
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  const implementation: FindSourceMapURL | undefined = (globalThis as any)[
    bundlerFindSourceMapURLSymbol
  ]
  return implementation === undefined
    ? null
    : implementation(scriptNameOrSourceURL)
}

const invalidSourceMap = Symbol('invalid-source-map')
const sourceMapURLs = new LRUCache<string | typeof invalidSourceMap>(
  512 * 1024 * 1024,
  (url, sourceURL) =>
    sourceURL.length +
    (url === invalidSourceMap
      ? // Guestimate a small source map so invalid entries don't fill the cache.
        8 * 1024
      : // these URLs contain only ASCII characters so .length is equal to Buffer.byteLength
        url.length)
)

/**
 * Makes React give a fake function its virtual `about://React/...` URL without
 * attaching an actual source map to it.
 *
 * Node.js never releases the source map of an eval'd script. Inlining the
 * module's source map as a `data:` URL would retain a copy of it for every fake
 * function, and editing a module creates new fake functions for all the frames
 * that moved. We don't need those copies: we map the frames through the
 * module's own source map after `devirtualizeReactServerURL`.
 *
 * Node.js doesn't load source maps from `about:` URLs.
 */
const VIRTUAL_SOURCE_MAP_URL = 'about:blank'

/**
 * The `findSourceMapURL` option of the Flight clients that run on the server
 * (SSR, "use cache", ...). React calls it for every fake function it creates
 * for a replayed Server Component stack frame.
 *
 * With a source map URL, the fake function gets a virtual
 * `about://React/<env>/<chunk>?<n>` URL and a `sourceMappingURL` comment.
 * Under `--enable-source-maps`, Node.js then eagerly records source map
 * metadata for each of these scripts, including the length of every line of
 * their padding (as many newlines as the frame's line in the chunk). With
 * many frames, that is a lot of CPU time and memory for data we never need.
 *
 * Without a source map URL, React names the fake function after the chunk
 * it points into instead, and its positions are padded to match the chunk.
 * For chunks loaded from disk, Node.js and our own stack handling
 * (`patch-error-inspect`, the dev overlay middlewares) then map the frames
 * lazily through the chunk's source map. Only an attached debugger needs the
 * source map URL on the fake function itself. React caches fake functions,
 * so frames created before a debugger attached stay unmapped in it.
 *
 * Any other script keeps a source map URL, e.g. modules evaluated by server
 * HMR, whose URL has a query: without one, React re-encodes the fake
 * function's URL, so it would no longer match the script Node.js knows the
 * source map of. See `VIRTUAL_SOURCE_MAP_URL` for how we avoid inlining the
 * source map in that case.
 */
export function findSourceMapURLDEV(
  scriptNameOrSourceURL: string
): string | null {
  if (isPlainAbsoluteFilePath(scriptNameOrSourceURL) && !isInspectorActive()) {
    return null
  }
  return findSourceMapURLWithBundlerDEV(scriptNameOrSourceURL)
}

/**
 * Whether `scriptNameOrSourceURL` is an absolute POSIX path that the fake
 * function's URL (React uses `encodeURI('file://' + path)`) still points at,
 * i.e. one that `fileURLToPath` turns back into the same path.
 * React doesn't turn Windows paths into `file:` URLs, so those keep the
 * source map URL.
 */
function isPlainAbsoluteFilePath(scriptNameOrSourceURL: string): boolean {
  return (
    scriptNameOrSourceURL.startsWith('/') &&
    // `encodeURI` keeps `?` and `#`, which would start the URL's query or
    // fragment. Paths containing `%` are left alone too, so that there are no
    // encoding round-trip surprises.
    !/[?#%]/.test(scriptNameOrSourceURL)
  )
}

function findSourceMapURLWithBundlerDEV(
  scriptNameOrSourceURL: string
): string | null {
  try {
    const bundlerSourceMapURL = bundlerFindSourceMapURL(scriptNameOrSourceURL)
    if (bundlerSourceMapURL !== null) {
      return bundlerSourceMapURL
    }
  } catch (cause) {
    console.error(
      `${scriptNameOrSourceURL}: Failed to find the source map URL. Cause: ${cause}`
    )
  }

  // The bundler has no URL for this script's source map (e.g. Webpack, or
  // modules evaluated by server HMR), but Node.js may know the source map.
  if (!isInspectorActive()) {
    try {
      return findSourceMap(scriptNameOrSourceURL) === undefined
        ? null
        : VIRTUAL_SOURCE_MAP_URL
    } catch {
      // Invalid source map. Reported (once) below.
    }
  }

  // A debugger can only map the fake function through its own source map, so
  // inline the one Node.js knows as a `data:` URL.
  let sourceMapURL = sourceMapURLs.get(scriptNameOrSourceURL)
  if (sourceMapURL === undefined) {
    let sourceMapPayload: ModernSourceMapPayload | undefined
    try {
      sourceMapPayload = findSourceMapPayload(scriptNameOrSourceURL)
    } catch (cause) {
      console.error(
        `${scriptNameOrSourceURL}: Invalid source map. Only conformant source maps can be used to find the original code. Cause: ${cause}`
      )
    }

    if (sourceMapPayload === undefined) {
      sourceMapURL = invalidSourceMap
    } else {
      // TODO: Might be more efficient to extract the relevant section from Index Maps.
      // Unclear if that search is worth the smaller payload we have to stringify.
      const sourceMapJSON = JSON.stringify(sourceMapPayload)
      const sourceMapURLData = Buffer.from(sourceMapJSON, 'utf8').toString(
        'base64'
      )
      sourceMapURL = `data:application/json;base64,${sourceMapURLData}`
    }

    sourceMapURLs.set(scriptNameOrSourceURL, sourceMapURL)
  }

  return sourceMapURL === invalidSourceMap ? null : sourceMapURL
}

export function devirtualizeReactServerURL(sourceURL: string): string {
  if (sourceURL.startsWith('about://React/')) {
    // about://React/Server/file://<filename>?42 => file://<filename>
    const envIdx = sourceURL.indexOf('/', 'about://React/'.length)
    const suffixIdx = sourceURL.lastIndexOf('?')
    if (envIdx > -1 && suffixIdx > -1) {
      return decodeURI(sourceURL.slice(envIdx + 1, suffixIdx))
    }
  }
  return sourceURL
}

function isAnonymousFrameLikelyJSNative(methodName: string): boolean {
  // Anonymous frames can also be produced in React parent stacks either from
  // host components or Server Components. We don't want to ignore those.
  // This could hide user-space methods that are named like native JS methods but
  // should you really do that?
  return (
    // e.g. JSON.parse
    methodName.startsWith('JSON.') ||
    // E.g. Promise.withResolves
    methodName.startsWith('Function.') ||
    // various JS built-ins
    methodName.startsWith('Promise.') ||
    methodName.startsWith('Array.') ||
    methodName.startsWith('Set.') ||
    methodName.startsWith('Map.')
  )
}

export function ignoreListAnonymousStackFramesIfSandwiched<Frame>(
  frames: Frame[],
  isAnonymousFrame: (frame: Frame) => boolean,
  isIgnoredFrame: (frame: Frame) => boolean,
  getMethodName: (frame: Frame) => string,
  /** only passes frames for which `isAnonymousFrame` and their method is a native JS method or `isIgnoredFrame` return true */
  ignoreFrame: (frame: Frame) => void
): void {
  for (let i = 1; i < frames.length; i++) {
    const currentFrame = frames[i]
    if (!(
      isAnonymousFrame(currentFrame) &&
      isAnonymousFrameLikelyJSNative(getMethodName(currentFrame))
    )) {
      continue
    }

    const previousFrameIsIgnored = isIgnoredFrame(frames[i - 1])
    if (previousFrameIsIgnored && i < frames.length - 1) {
      let ignoreSandwich = false
      let j = i + 1
      for (j; j < frames.length; j++) {
        const nextFrame = frames[j]
        const nextFrameIsAnonymous =
          isAnonymousFrame(nextFrame) &&
          isAnonymousFrameLikelyJSNative(getMethodName(nextFrame))
        if (nextFrameIsAnonymous) {
          continue
        }

        const nextFrameIsIgnored = isIgnoredFrame(nextFrame)
        if (nextFrameIsIgnored) {
          ignoreSandwich = true
          break
        }
      }

      if (ignoreSandwich) {
        for (i; i < j; i++) {
          ignoreFrame(frames[i])
        }
      }
    }
  }
}
