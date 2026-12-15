import * as fs from 'fs'
import * as path from 'path'
import * as url from 'url'
import type * as util from 'util'
import { SourceMapConsumer as SyncSourceMapConsumer } from 'next/dist/compiled/source-map'
import {
  type ModernSourceMapPayload,
  devirtualizeReactServerURL,
  findApplicableSourceMapPayload,
  findSourceMapPayload,
  ignoreListAnonymousStackFramesIfSandwiched as ignoreListAnonymousStackFramesIfSandwichedGeneric,
  sourceMapIgnoreListsEverything,
} from './lib/source-maps'
import { parseStack, type StackFrame } from './lib/parse-stack'
import type { IgnorableStackFrame } from '../next-devtools/server/shared'
import { workUnitAsyncStorage } from './app-render/work-unit-async-storage.external'
import { getThirdPartyPackageName } from './lib/third-party-package'
import { dim, italic, stdoutIsTerminal } from '../lib/picocolors'

type FindSourceMapPayload = (
  sourceURL: string
) => ModernSourceMapPayload | undefined
// Find a source map using the bundler's API.
// This is only a fallback for when Node.js fails to due to bugs e.g. https://github.com/nodejs/node/issues/52102
// TODO: Remove once all supported Node.js versions are fixed.
// TODO(veil): Set from Webpack as well
//
// Stored on `globalThis` for the same reason as the code frame renderer below:
// this module is bundled into several runtimes that each get their own copy,
// and the copy that installs the implementation is not necessarily the one that
// symbolicates a frame. The dev validation worker depends on that, because it
// installs its implementation from the worker bundle while the frames are
// symbolicated by the app-page bundle's copy.
const BUNDLER_FIND_SOURCE_MAP = Symbol.for('next.dev.bundlerFindSourceMap')
type GlobalWithBundlerFindSourceMap = typeof globalThis & {
  [BUNDLER_FIND_SOURCE_MAP]?: FindSourceMapPayload
}

export function setBundlerFindSourceMapImplementation(
  findSourceMapImplementation: FindSourceMapPayload
): void {
  ;(globalThis as GlobalWithBundlerFindSourceMap)[BUNDLER_FIND_SOURCE_MAP] =
    findSourceMapImplementation
}

function bundlerFindSourceMapPayload(
  sourceURL: string
): ModernSourceMapPayload | undefined {
  return (globalThis as GlobalWithBundlerFindSourceMap)[
    BUNDLER_FIND_SOURCE_MAP
  ]?.(sourceURL)
}

// Code frame renderer - injected by dev/build to avoid hard dependency on native bindings
type CodeFrameRenderer = (
  frame: IgnorableStackFrame,
  source: string | null,
  colors: boolean
) => string | null

// The code-frame renderer is stored on `globalThis` rather than in a module
// variable because this module is bundled into several runtimes (the dev
// server, the app-page runtime bundle, and the dev worker bundles) that each
// get their own copy. `Error.prepareStackTrace` is a single process-global, so
// whichever copy patched it last is the one that renders errors, which may not
// be the copy `setCodeFrameRenderer` was called on. Sharing the renderer
// through a `globalThis` symbol lets any copy install it and any copy read it.
const CODE_FRAME_RENDERER = Symbol.for('next.dev.codeFrameRenderer')
type GlobalWithCodeFrameRenderer = typeof globalThis & {
  [CODE_FRAME_RENDERER]?: CodeFrameRenderer
}

export function setCodeFrameRenderer(renderer: CodeFrameRenderer): void {
  ;(globalThis as GlobalWithCodeFrameRenderer)[CODE_FRAME_RENDERER] = renderer
}

function getOriginalCodeFrame(
  frame: IgnorableStackFrame,
  source: string | null,
  colors: boolean = stdoutIsTerminal
): string | null {
  const codeFrameRenderer = (globalThis as GlobalWithCodeFrameRenderer)[
    CODE_FRAME_RENDERER
  ]
  if (!codeFrameRenderer) {
    // No renderer available - gracefully degrade
    return null
  }
  return codeFrameRenderer(frame, source, colors)
}

interface SourceMapCacheEntry {
  map: SyncSourceMapConsumer
  payload: ModernSourceMapPayload
  /** URL of the generated file, used to read its content for name validation. */
  generatedURL: string
  /**
   * Lazily read content of the generated file.
   * `undefined` = not read yet, `null` = could not be read.
   */
  generatedSource?: string | null
}

/** Cache scoped to a single stack, keyed by the frame's (generated) file. */
type SourceMapCache = Map<string, null | SourceMapCacheEntry>

// Constructing a consumer indexes the whole payload — expensive for large
// chunk maps and previously paid per frame — so consumers are shared across
// all frames and errors whose lookups returned the same payload. The inner
// key is the URL the consumer resolves relative `sources` against.
const sourceMapConsumers = new WeakMap<
  ModernSourceMapPayload,
  Map<string, SyncSourceMapConsumer>
>()

function getOrCreateSourceMapConsumer(
  payload: ModernSourceMapPayload,
  sourceMapURL: string
): SyncSourceMapConsumer {
  let consumersByURL = sourceMapConsumers.get(payload)
  let consumer = consumersByURL?.get(sourceMapURL)
  if (consumer === undefined) {
    consumer = new SyncSourceMapConsumer(
      payload,
      // @ts-expect-error: our typings don't include this parameter but it is here.
      sourceMapURL
    )
    if (consumersByURL === undefined) {
      consumersByURL = new Map()
      // Throws for payloads that aren't objects; those are invalid source
      // maps anyway, and the caller reports them.
      sourceMapConsumers.set(payload, consumersByURL)
    }
    consumersByURL.set(sourceMapURL, consumer)
  }
  return consumer
}

/**
 * Names from a source map's mappings, indexed by generated line (1-based).
 * Each line's entries are sorted by generated column (0-based).
 */
type NameMappingsByLine = Map<number, Array<{ column: number; name: string }>>

// Building the index walks every mapping, so it's cached per payload like the
// consumers.
const nameMappingsByPayload = new WeakMap<
  ModernSourceMapPayload,
  NameMappingsByLine
>()

function addNameMappings(
  nameMappings: NameMappingsByLine,
  payload: ModernSourceMapPayload,
  lineOffset0: number,
  columnOffset0: number
): void {
  if ('sections' in payload) {
    // Iterate the sections ourselves instead of using `eachMapping` on an
    // `IndexedSourceMapConsumer`: it throws for mappings without a source
    // (`No element indexed by null`), which Turbopack emits.
    for (const section of payload.sections) {
      addNameMappings(
        nameMappings,
        section.map,
        lineOffset0 + section.offset.line,
        section.offset.line === 0
          ? columnOffset0 + section.offset.column
          : section.offset.column
      )
    }
    return
  }
  if (payload.names === undefined || payload.names.length === 0) {
    return
  }
  // Only the mappings and names are needed to find names.
  new SyncSourceMapConsumer({
    // The typings expect a string, but the consumer compares it loosely.
    version: String(payload.version),
    sources: payload.sources,
    names: payload.names,
    mappings: payload.mappings,
  }).eachMapping((mapping) => {
    if (!mapping.name) {
      return
    }
    // `generatedLine` is 1-based, offsets are 0-based.
    const generatedLine = mapping.generatedLine + lineOffset0
    const generatedColumn =
      mapping.generatedLine === 1
        ? mapping.generatedColumn + columnOffset0
        : mapping.generatedColumn
    let lineEntries = nameMappings.get(generatedLine)
    if (lineEntries === undefined) {
      lineEntries = []
      nameMappings.set(generatedLine, lineEntries)
    }
    lineEntries.push({ column: generatedColumn, name: mapping.name })
  })
}

/**
 * Returns the mappings that carry a name, indexed by generated position.
 *
 * `originalPositionFor` can't be used for this: it returns the mapping at or
 * before a position, while the name we need is at or shortly after the start
 * of the enclosing function.
 */
function getNameMappings(payload: ModernSourceMapPayload): NameMappingsByLine {
  let nameMappings = nameMappingsByPayload.get(payload)
  if (nameMappings === undefined) {
    nameMappings = new Map()
    try {
      addNameMappings(nameMappings, payload, 0, 0)
      for (const lineEntries of nameMappings.values()) {
        lineEntries.sort((a, b) => a.column - b.column)
      }
    } catch {
      // Malformed mappings: don't deobfuscate names from this source map.
      nameMappings.clear()
    }
    nameMappingsByPayload.set(payload, nameMappings)
  }
  return nameMappings
}

function getGeneratedSource(entry: SourceMapCacheEntry): string | null {
  if (entry.generatedSource === undefined) {
    entry.generatedSource = null
    try {
      let filePath: string | null = null
      if (entry.generatedURL.startsWith('file://')) {
        filePath = url.fileURLToPath(entry.generatedURL)
      } else if (path.isAbsolute(entry.generatedURL)) {
        filePath = entry.generatedURL
      }
      // Other URLs (e.g. `webpack-internal://`) can't be read from disk.
      if (filePath !== null) {
        // The path is only known at runtime; don't let file tracing treat
        // this read as a dependency on arbitrary files.
        entry.generatedSource = fs.readFileSync(
          /* turbopackIgnore: true */ filePath,
          'utf8'
        )
      }
    } catch {}
  }
  return entry.generatedSource
}

/** Offset of the start of the 1-based `line1` in `source`, or -1. */
function getLineOffset(source: string, line1: number): number {
  if (line1 < 1) {
    return -1
  }
  let lineStart = 0
  for (let currentLine = 1; currentLine < line1; currentLine++) {
    const nextNewline = source.indexOf('\n', lineStart)
    if (nextNewline === -1) {
      return -1
    }
    lineStart = nextNewline + 1
  }
  return lineStart
}

// What may come between the start of a function (where V8's enclosing
// position points) and its name, e.g. `async function ` or `static get `.
const FUNCTION_HEAD_BEFORE_NAME =
  /^(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?(?:function\s*\*?\s*|\*\s*)?$/

/**
 * Whether the identifier `name` is the name of the function that starts at
 * `functionStart`, i.e. it's at `namePosition`, only a function head (e.g.
 * `async function `) comes before it, and it's followed by a character that
 * can follow a function name (`(`, `=`, `:` or whitespace).
 */
function isFunctionNameAt(
  source: string,
  functionStart: number,
  namePosition: number,
  name: string
): boolean {
  if (
    !FUNCTION_HEAD_BEFORE_NAME.test(source.slice(functionStart, namePosition))
  ) {
    return false
  }
  if (!source.startsWith(name, namePosition)) {
    return false
  }
  const end = namePosition + name.length
  return end < source.length && /[(=:\s]/.test(source[end])
}

// The head of an anonymous function expression up to and including the `(`
// of its parameters, e.g. `async function(`.
const ANONYMOUS_FUNCTION_HEAD_UP_TO_PARAMS =
  /^(?:async\s*)?function\s*\*?\s*\($/

// Includes non-ASCII identifier characters, e.g. `π`. Surrogates (halves of
// characters outside the BMP) count too, so that such identifiers are never
// mistaken for a boundary.
const IDENTIFIER_CHAR = /^[\p{ID_Continue}$\u200c\u200d\ud800-\udfff]$/u

function isIdentifierChar(char: string | undefined): boolean {
  return char !== undefined && IDENTIFIER_CHAR.test(char)
}

/**
 * Whether the function starting at `functionStart` is an anonymous function
 * expression assigned to a variable named `name`, e.g.
 * `let a=async function(){}`. V8 infers the function's name from the binding.
 */
function isFunctionBoundToName(
  source: string,
  lineOffset: number,
  functionStart: number,
  name: string
): boolean {
  let end = functionStart
  while (end > lineOffset && /\s/.test(source[end - 1])) {
    end--
  }
  // `=`, but not `==`, `!=`, `<=`, `+=`, etc.
  if (source[end - 1] !== '=' || /[=!<>+\-*/%&|^?]/.test(source[end - 2])) {
    return false
  }
  end--
  while (end > lineOffset && /\s/.test(source[end - 1])) {
    end--
  }
  const nameStart = end - name.length
  if (nameStart < lineOffset || !source.startsWith(name, nameStart)) {
    return false
  }
  // A property assignment (`x.a=`) or a longer identifier isn't the binding.
  const before = source[nameStart - 1]
  return (
    nameStart === lineOffset || (!isIdentifierChar(before) && before !== '.')
  )
}

/**
 * Whether `namePosition` is where Turbopack maps the original name of an
 * anonymous function expression: right after the `(` of its parameters, when
 * there are no parameters (`function()`) or the first one is destructured
 * (`function({a})`, `function([a])`). For other parameters (e.g.
 * `function(a)`), a mapping there may be the parameter's own name.
 */
function isAnonymousFunctionNameSlot(
  source: string,
  functionStart: number,
  namePosition: number
): boolean {
  const char = source[namePosition]
  return (
    (char === ')' || char === '{' || char === '[') &&
    ANONYMOUS_FUNCTION_HEAD_UP_TO_PARAMS.test(
      source.slice(functionStart, namePosition)
    )
  )
}

// Upper bound for the length of the function head before the name, e.g.
// `async function ` is 15 characters.
const MAX_ENCLOSING_POSITION_TO_NAME_DISTANCE = 24

/**
 * Finds the original name of the function that starts at the given enclosing
 * position, if the source map has a name mapping for it and the generated code
 * at that mapping really is the frame's (minified) function name.
 */
function findOriginalFunctionName(
  entry: SourceMapCacheEntry,
  enclosingLine1: number,
  enclosingColumn0: number,
  generatedName: string
): string | null {
  const lineEntries = getNameMappings(entry.payload).get(enclosingLine1)
  if (lineEntries === undefined) {
    return null
  }
  // Binary search for the first name mapping at or after the enclosing position.
  let low = 0
  let high = lineEntries.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (lineEntries[mid].column < enclosingColumn0) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  if (low === lineEntries.length) {
    return null
  }
  // Without the generated code we can't tell whether a mapping is for the
  // function's name or for something else, so don't guess.
  const generatedSource = getGeneratedSource(entry)
  if (generatedSource === null) {
    return null
  }
  const lineOffset = getLineOffset(generatedSource, enclosingLine1)
  if (lineOffset === -1) {
    return null
  }
  const functionStart = lineOffset + enclosingColumn0
  // Minifiers turn some named functions into anonymous function expressions
  // assigned to the (minified) name, e.g. `let a=async function(){}`. The
  // original name is then mapped inside the function head instead.
  let isBoundToName: boolean | undefined
  // Some minifiers also map keywords such as `async` to a name, so skip
  // mappings until one is at the function's (minified) name.
  for (let i = low; i < lineEntries.length; i++) {
    const candidate = lineEntries[i]
    if (
      candidate.column - enclosingColumn0 >=
      MAX_ENCLOSING_POSITION_TO_NAME_DISTANCE
    ) {
      break
    }
    const namePosition = lineOffset + candidate.column
    if (
      isFunctionNameAt(
        generatedSource,
        functionStart,
        namePosition,
        generatedName
      )
    ) {
      return candidate.name
    }
    if (
      isAnonymousFunctionNameSlot(generatedSource, functionStart, namePosition)
    ) {
      isBoundToName ??= isFunctionBoundToName(
        generatedSource,
        lineOffset,
        functionStart,
        generatedName
      )
      // Only the first mapping in the name slot can be the function's name;
      // later ones are e.g. for its parameters.
      return isBoundToName ? candidate.name : null
    }
  }
  return null
}

/**
 * Replaces the function name in a V8 method name
 * (`[async] [new] [TypeName.]functionName[ [as alias]]`) with its original
 * name from the source map, if one can be found.
 */
function deobfuscateMethodName(
  methodName: string,
  entry: SourceMapCacheEntry,
  enclosingPosition: EnclosingPosition
): string {
  let functionStart = 0
  let functionEnd = methodName.length
  if (methodName.startsWith('async ')) {
    functionStart = 'async '.length
  }
  if (methodName.startsWith('new ', functionStart)) {
    functionStart += 'new '.length
  }
  const aliasIndex = methodName.indexOf(' [as ', functionStart)
  if (aliasIndex !== -1) {
    functionEnd = aliasIndex
  }
  const dotIndex = methodName.lastIndexOf('.', functionEnd)
  if (dotIndex !== -1 && dotIndex >= functionStart) {
    functionStart = dotIndex + 1
  }
  const generatedName = methodName.slice(functionStart, functionEnd)
  if (generatedName === '' || generatedName === '<anonymous>') {
    return methodName
  }

  const originalName = findOriginalFunctionName(
    entry,
    enclosingPosition.line1,
    enclosingPosition.column1 - 1,
    generatedName
  )
  if (originalName === null) {
    return methodName
  }
  return (
    methodName.slice(0, functionStart) +
    originalName +
    methodName.slice(functionEnd)
  )
}

function frameToString(
  methodName: string | null,
  sourceURL: string | null,
  line1: number | null,
  column1: number | null
): string {
  let sourceLocation = line1 !== null ? `:${line1}` : ''
  if (column1 !== null && sourceLocation !== '') {
    sourceLocation += `:${column1}`
  }

  let fileLocation: string | null
  if (
    sourceURL !== null &&
    sourceURL.startsWith('file://') &&
    URL.canParse(sourceURL)
  ) {
    // If not relative to CWD, the path is ambiguous to IDEs and clicking will prompt to select the file first.
    // In a multi-app repo, this leads to potentially larger file names but will make clicking snappy.
    // There's no tradeoff for the cases where `dir` in `next dev [dir]` is omitted
    // since relative to cwd is both the shortest and snappiest.
    fileLocation = path.relative(process.cwd(), url.fileURLToPath(sourceURL))
  } else if (sourceURL !== null && sourceURL.startsWith('/')) {
    fileLocation = path.relative(process.cwd(), sourceURL)
  } else {
    fileLocation = sourceURL
  }

  return methodName
    ? `    at ${methodName} (${fileLocation}${sourceLocation})`
    : `    at ${fileLocation}${sourceLocation}`
}

function computeErrorName(error: Error): string {
  // TODO: Node.js seems to use a different algorithm
  // class ReadonlyRequestCookiesError extends Error {}` would read `ReadonlyRequestCookiesError: [...]`
  // in the stack i.e. seems like under certain conditions it favors the constructor name.
  return error.name || 'Error'
}

// Records where the frames start in a stack produced by
// `prepareUnsourcemappedStackTrace`, so they can be parsed without having to
// guess where the message ends. Uses `Symbol.for` since this module is bundled
// into several runtimes, and any copy may have formatted a given stack.
//
// It also records where each frame's enclosing function starts, which is used
// to recover original function names from source maps.
const STACK_FRAMES_START = Symbol.for('next.dev.stackFramesStart')

/** Where the function enclosing a stack frame's position starts. */
interface EnclosingPosition {
  line1: number
  column1: number
}

interface RecordedStack {
  stack: string
  framesStart: number
  /**
   * One entry per formatted frame line, in order. Absent in runtimes without
   * the V8 enclosing position APIs, and in stacks recorded by older copies of
   * this module.
   */
  enclosingPositions?: Array<EnclosingPosition | null>
}

type ErrorWithStackFramesStart = Error & {
  [STACK_FRAMES_START]?: RecordedStack
}

/**
 * V8's `CallSite`, with the enclosing position APIs marked optional since
 * other runtimes (e.g. Bun) don't implement them.
 * @see https://v8.dev/docs/stack-trace-api
 */
interface CallSite {
  toString(): string
  getEnclosingLineNumber?(): number | null
  getEnclosingColumnNumber?(): number | null
}

function getEnclosingPositions(
  structuredStackTrace: CallSite[]
): Array<EnclosingPosition | null> | undefined {
  let enclosingPositions: Array<EnclosingPosition | null> | undefined
  for (let i = 0; i < structuredStackTrace.length; i++) {
    const callSite = structuredStackTrace[i]
    let position: EnclosingPosition | null = null
    try {
      const enclosingLine1 = callSite.getEnclosingLineNumber?.()
      const enclosingColumn1 = callSite.getEnclosingColumnNumber?.()
      if (enclosingLine1 != null && enclosingColumn1 != null) {
        position = { line1: enclosingLine1, column1: enclosingColumn1 }
      }
    } catch {
      // Name recovery is best-effort.
    }
    if (position !== null && enclosingPositions === undefined) {
      enclosingPositions = new Array(i).fill(null)
    }
    enclosingPositions?.push(position)
  }
  return enclosingPositions
}

function prepareUnsourcemappedStackTrace(
  error: Error,
  structuredStackTrace: CallSite[]
): string {
  const name = computeErrorName(error)
  const message = error.message || ''
  let stack = name + ': ' + message
  const framesStart = stack.length
  for (let i = 0; i < structuredStackTrace.length; i++) {
    stack += '\n    at ' + structuredStackTrace[i].toString()
  }
  const recorded: RecordedStack = {
    stack,
    framesStart,
    enclosingPositions: getEnclosingPositions(structuredStackTrace),
  }
  // Record where the real stack frames start
  try {
    // Non-enumerable so that it doesn't show up when inspecting the error.
    Object.defineProperty(error, STACK_FRAMES_START, {
      value: recorded,
      configurable: true,
      writable: true,
    })
  } catch {
    // The error may be frozen. We'll fall back to finding the frames by
    // matching the message.
  }
  return stack
}

/**
 * The recorded stack info, if `stack` is still the stack we formatted.
 * Callers pass a single snapshot of `error.stack`, which may be a getter.
 */
function getRecordedStack(
  error: Error,
  stack: string
): RecordedStack | undefined {
  const recorded = (error as ErrorWithStackFramesStart)[STACK_FRAMES_START]
  // `error.stack` may have been replaced after we formatted it.
  if (recorded !== undefined && recorded.stack === stack) {
    return recorded
  }
  return undefined
}

/**
 * Returns the part of `stack` after the message, so the stack parser
 * can't mistake message lines for frames (e.g. a line starting with a URL or
 * with "webpack"/"turbopack").
 */
function getUnparsedStackFrames(
  error: Error,
  errorName: string,
  stack: string,
  recorded: RecordedStack | undefined
): string {
  if (recorded !== undefined) {
    return stack.slice(recorded.framesStart)
  }
  let unparsedStack = stack
  // Errors printing by `prepareUnsourcemappedStackTrace` are `Error: <message>` so attempt to strip that prefix
  if (unparsedStack.startsWith(errorName)) {
    unparsedStack = unparsedStack.slice(errorName.length)
  }
  if (unparsedStack.startsWith(': ')) {
    unparsedStack = unparsedStack.slice(': '.length)
  }
  if (unparsedStack.startsWith(error.message)) {
    unparsedStack = unparsedStack.slice(error.message.length)
  }
  return unparsedStack
}

interface StackFrameWithEnclosingPosition extends StackFrame {
  enclosingPosition?: EnclosingPosition
}

function countNewlines(text: string, start: number): number {
  let count = 0
  for (
    let index = text.indexOf('\n', start);
    index !== -1;
    index = text.indexOf('\n', index + 1)
  ) {
    count++
  }
  return count
}

/**
 * Parses the frames of a stack formatted by `prepareUnsourcemappedStackTrace`.
 * Lines are parsed one by one so that each parsed frame keeps the enclosing
 * position recorded for its line, even if the parser skips some lines.
 */
function parseRecordedStack(
  unparsedStack: string,
  recorded: RecordedStack | undefined
): StackFrameWithEnclosingPosition[] {
  const enclosingPositions = recorded?.enclosingPositions
  if (recorded === undefined || enclosingPositions === undefined) {
    return parseStack(unparsedStack)
  }
  const lines = unparsedStack.split('\n')
  // Each recorded frame must be exactly one line. If a frame contained a
  // newline (e.g. in its function name), lines don't match frames. Compare
  // against the full recorded stack since `unparsedStack` may have been cut
  // short, which could hide extra lines.
  if (
    lines[0] !== '' ||
    countNewlines(recorded.stack, recorded.framesStart) !==
      enclosingPositions.length
  ) {
    return parseStack(unparsedStack)
  }
  const frames: StackFrameWithEnclosingPosition[] = []
  for (let i = 1; i < lines.length; i++) {
    const parsed = parseStack(lines[i])
    if (parsed.length !== 1) {
      continue
    }
    const frame: StackFrameWithEnclosingPosition = parsed[0]
    const enclosingPosition = enclosingPositions[i - 1]
    if (enclosingPosition !== null) {
      frame.enclosingPosition = enclosingPosition
    }
    frames.push(frame)
  }
  return frames
}

function shouldIgnoreListGeneratedFrame(file: string): boolean {
  return file.startsWith('node:') || file.includes('node_modules')
}

function shouldIgnoreListOriginalFrame(file: string): boolean {
  return file.includes('node_modules')
}

interface SourcemappableStackFrame extends StackFrame {
  file: NonNullable<StackFrame['file']>
}

interface SourceMappedFrame {
  stack: IgnorableStackFrame
  // DEV only
  code: string | null
}

function createUnsourcemappedFrame(
  frame: SourcemappableStackFrame
): SourceMappedFrame {
  return {
    stack: {
      file: frame.file,
      line1: frame.line1,
      column1: frame.column1,
      methodName: frame.methodName,
      arguments: frame.arguments,
      ignored: shouldIgnoreListGeneratedFrame(frame.file),
    },
    code: null,
  }
}

function ignoreListAnonymousStackFramesIfSandwiched(
  sourceMappedFrames: Array<{
    stack: IgnorableStackFrame
    code: string | null
  }>
) {
  return ignoreListAnonymousStackFramesIfSandwichedGeneric(
    sourceMappedFrames,
    (frame) => frame.stack.file === '<anonymous>',
    (frame) => frame.stack.ignored,
    (frame) => frame.stack.methodName,
    (frame) => {
      frame.stack.ignored = true
    }
  )
}

/**
 * @param frame
 * @param sourceMapCache
 * @returns The original frame if not sourcemapped.
 */
function getSourcemappedFrameIfPossible(
  frame: SourcemappableStackFrame,
  sourceMapCache: SourceMapCache,
  inspectOptions: util.InspectOptions,
  enclosingPosition: EnclosingPosition | undefined
): {
  stack: IgnorableStackFrame
  code: string | null
} {
  let sourceMapCacheEntry = sourceMapCache.get(frame.file)
  let sourceMapConsumer: SyncSourceMapConsumer
  let sourceMapPayload: ModernSourceMapPayload
  if (sourceMapCacheEntry === undefined) {
    // Fake frame scripts (`about://React/Server/file:///path/to/chunk.js?42`)
    // have their positions padded to match the underlying chunk, so they
    // resolve via the chunk's source map.
    let sourceURL = devirtualizeReactServerURL(frame.file)
    // e.g. "/Users/foo/APP/.next/server/chunks/ssr/[root-of-the-server]__2934a0._.js"
    // or "C:\Users\foo\APP\.next\server\chunks\ssr\[root-of-the-server]__2934a0._.js"
    // will be keyed by Node.js as "file:///APP/.next/server/chunks/ssr/[root-of-the-server]__2934a0._.js".
    // This is likely caused by `callsite.toString()` in `Error.prepareStackTrace converting file URLs to paths.
    //
    // But frame.file might also be "webpack-internal:///(rsc)/./app/bad-sourcemap/page.js" or
    // "<anonymous>" or "node:internal/process/task_queues" here
    if (path.isAbsolute(sourceURL)) {
      sourceURL = url.pathToFileURL(sourceURL).toString()
    }
    let maybeSourceMapPayload: ModernSourceMapPayload | undefined
    try {
      maybeSourceMapPayload = findSourceMapPayload(sourceURL)

      if (
        maybeSourceMapPayload === undefined &&
        sourceURL.startsWith('file://')
      ) {
        // Devirtualizing React's fake frame URL decodes the path, while Node.js
        // keys its source map cache by the `pathToFileURL` encoding of the same
        // path, so a path containing characters that encoding escapes (such as
        // the brackets in Turbopack's `[root-of-the-server]` chunks) misses
        // above. Node.js also accepts the plain path, which is unambiguous for
        // both interpretations, so retry with that before giving up.
        //
        // TODO(veil): Making React's fake frame URLs reversible, as proposed in
        // https://github.com/react/react/pull/37105, would let the first lookup
        // succeed on its own and retire this retry.
        maybeSourceMapPayload = findSourceMapPayload(
          url.fileURLToPath(sourceURL)
        )
      }
    } catch (cause) {
      // We should not log an actual error instance here because that will re-enter
      // this codepath during error inspection and could lead to infinite recursion.
      console.error(
        `${sourceURL}: Invalid source map. Only conformant source maps can be used to find the original code. Cause: ${cause}`
      )
      // If loading fails once, it'll fail every time.
      // So set the cache to avoid duplicate errors.
      sourceMapCache.set(frame.file, null)
      // Don't even fall back to the bundler because it might be not as strict
      // with regards to parsing and then we fail later once we consume the
      // source map payload.
      // This essentially avoids a redundant error where we fail here and then
      // later on consumption because the bundler just handed back an invalid
      // source map.
      return createUnsourcemappedFrame(frame)
    }
    if (maybeSourceMapPayload === undefined) {
      maybeSourceMapPayload = bundlerFindSourceMapPayload(sourceURL)
    }

    if (maybeSourceMapPayload === undefined) {
      return createUnsourcemappedFrame(frame)
    }
    sourceMapPayload = maybeSourceMapPayload
    try {
      // Pass the source map URL as the second parameter so that the consumer
      // can resolve relative paths in the source map's `sources` array. This is
      // a guess! Turbopack places .map files as siblings to the chunks so this
      // is sufficient to compute relative paths but is actually wrong (the
      // chunk and sourcemap have different content hashes). We are using the
      // node API to read the sourcemap and it doesn't give us access to the
      // URI. `sourceURL` is already devirtualized so that relative `sources`
      // resolve against the real chunk URL, not React's virtual one.
      const sourceMapURL = sourceURL + '.map'
      sourceMapConsumer = getOrCreateSourceMapConsumer(
        sourceMapPayload,
        sourceMapURL
      )
    } catch (cause) {
      // We should not log an actual error instance here because that will re-enter
      // this codepath during error inspection and could lead to infinite recursion.
      console.error(
        `${sourceURL}: Invalid source map. Only conformant source maps can be used to find the original code. Cause: ${cause}`
      )
      // If creating the consumer fails once, it'll fail every time.
      // So set the cache to avoid duplicate errors.
      sourceMapCache.set(frame.file, null)
      return createUnsourcemappedFrame(frame)
    }
    sourceMapCacheEntry = {
      map: sourceMapConsumer,
      payload: sourceMapPayload,
      generatedURL: sourceURL,
    }
    sourceMapCache.set(frame.file, sourceMapCacheEntry)
  } else if (sourceMapCacheEntry === null) {
    // We failed earlier getting the payload or consumer.
    // Just return an unsourcemapped frame.
    // Errors will already be logged.
    return createUnsourcemappedFrame(frame)
  } else {
    sourceMapConsumer = sourceMapCacheEntry.map
    sourceMapPayload = sourceMapCacheEntry.payload
  }

  const sourcePosition = sourceMapConsumer.originalPositionFor({
    column: (frame.column1 ?? 1) - 1,
    line: frame.line1 ?? 1,
  })

  const applicableSourceMap = findApplicableSourceMapPayload(
    (frame.line1 ?? 1) - 1,
    (frame.column1 ?? 1) - 1,
    sourceMapPayload
  )
  let ignored =
    applicableSourceMap !== undefined &&
    sourceMapIgnoreListsEverything(applicableSourceMap)
  if (sourcePosition.source === null) {
    return {
      stack: {
        arguments: frame.arguments,
        file: frame.file,
        line1: frame.line1,
        column1: frame.column1,
        methodName: frame.methodName,
        ignored: ignored || shouldIgnoreListGeneratedFrame(frame.file),
      },
      code: null,
    }
  }

  // TODO(veil): Upstream a method to sourcemap consumer that immediately says if a frame is ignored or not.
  if (applicableSourceMap === undefined) {
    console.error('No applicable source map found in sections for frame', frame)
  } else if (!ignored && shouldIgnoreListOriginalFrame(sourcePosition.source)) {
    // Externals may be libraries that don't ship ignoreLists.
    // This is really taking control away from libraries.
    // They should still ship `ignoreList` so that attached debuggers ignore-list their frames.
    // TODO: Maybe only ignore library sourcemaps if `ignoreList` is absent?
    // Though keep in mind that Turbopack omits empty `ignoreList`.
    // So if we establish this convention, we should communicate it to the ecosystem.
    ignored = true
  } else if (!ignored) {
    // TODO: O(n^2). Consider moving `ignoreList` into a Set
    const sourceIndex = applicableSourceMap.sources.indexOf(
      sourcePosition.source
    )
    ignored = applicableSourceMap.ignoreList?.includes(sourceIndex) ?? false
  }

  let methodName = frame.methodName
    ?.replace('__WEBPACK_DEFAULT_EXPORT__', 'default')
    ?.replace('__webpack_exports__.', '')
  // The name the source map has at the frame's position is usually not the
  // enclosing function's name (it's the callee or a variable at that column),
  // so look up the name at the start of the enclosing function instead.
  // Ignore-listed frames aren't printed unless explicitly requested, and their
  // (often large framework) source maps would be costly to index, so skip them.
  if (
    methodName &&
    enclosingPosition !== undefined &&
    (!ignored || process.env.__NEXT_SHOW_IGNORE_LISTED === 'true')
  ) {
    methodName = deobfuscateMethodName(
      methodName,
      sourceMapCacheEntry,
      enclosingPosition
    )
  }

  const originalFrame: IgnorableStackFrame = {
    methodName,
    file: sourcePosition.source,
    line1: sourcePosition.line,
    column1: sourcePosition.column + 1,
    // TODO: c&p from async createOriginalStackFrame but why not frame.arguments?
    arguments: [],
    ignored,
  }

  /** undefined = not yet computed */
  let codeFrame: string | null | undefined

  return {
    stack: originalFrame,
    get code() {
      if (codeFrame === undefined) {
        const sourceContent: string | null =
          sourceMapConsumer.sourceContentFor(
            sourcePosition.source,
            /* returnNullOnMissing */ true
          ) ?? null
        codeFrame = getOriginalCodeFrame(
          originalFrame,
          sourceContent,
          inspectOptions.colors
        )
      }
      return codeFrame
    },
  }
}

function parseAndSourceMap(
  error: Error,
  inspectOptions: util.InspectOptions
): string {
  const showIgnoreListed = process.env.__NEXT_SHOW_IGNORE_LISTED === 'true'
  // We could just read it from `error.stack`.
  // This works around cases where a 3rd party `Error.prepareStackTrace` implementation
  // doesn't implement the name computation correctly.
  const errorName = computeErrorName(error)
  // Read `error.stack` once: it may be a getter returning different values.
  const stack = String(error.stack)
  const recorded = getRecordedStack(error, stack)
  // We overwrote Error.prepareStackTrace earlier so error.stack is not sourcemapped.
  let unparsedStack = getUnparsedStackFrames(error, errorName, stack, recorded)

  let idx = unparsedStack.indexOf('react_stack_bottom_frame')
  if (idx !== -1) {
    idx = unparsedStack.lastIndexOf('\n', idx)
  } else {
    idx = unparsedStack.indexOf('react-stack-bottom-frame')
    if (idx !== -1) {
      idx = unparsedStack.lastIndexOf('\n', idx)
    }
  }
  if (idx !== -1 && !showIgnoreListed) {
    // Cut off everything after the bottom frame since it'll be React internals.
    unparsedStack = unparsedStack.slice(0, idx)
  }

  const unsourcemappedStack = parseRecordedStack(unparsedStack, recorded)
  const sourceMapCache: SourceMapCache = new Map()

  const sourceMappedFrames: Array<{
    stack: IgnorableStackFrame
    code: string | null
  }> = []
  let sourceFrame: null | string = null
  for (const frame of unsourcemappedStack) {
    if (frame.file === null) {
      sourceMappedFrames.push({
        code: null,
        stack: {
          file: frame.file,
          line1: frame.line1,
          column1: frame.column1,
          methodName: frame.methodName,
          arguments: frame.arguments,
          ignored: false,
        },
      })
    } else {
      const sourcemappedFrame = getSourcemappedFrameIfPossible(
        // We narrowed this earlier by bailing if `frame.file` is null.
        frame as SourcemappableStackFrame,
        sourceMapCache,
        inspectOptions,
        frame.enclosingPosition
      )
      sourceMappedFrames.push(sourcemappedFrame)

      // We can determine the sourceframe here.
      // anonymous frames won't have a sourceframe so we don't need to scan
      // all stacks again to check if they are sandwiched between ignored frames.
      if (
        sourceFrame === null &&
        // TODO: Is this the right choice?
        !sourcemappedFrame.stack.ignored &&
        sourcemappedFrame.code !== null
      ) {
        sourceFrame = sourcemappedFrame.code
      }
    }
  }

  ignoreListAnonymousStackFramesIfSandwiched(sourceMappedFrames)

  let sourceMappedStack = ''
  for (let i = 0; i < sourceMappedFrames.length; i++) {
    const frame = sourceMappedFrames[i]

    if (!frame.stack.ignored) {
      sourceMappedStack +=
        '\n' +
        frameToString(
          frame.stack.methodName,
          frame.stack.file,
          frame.stack.line1,
          frame.stack.column1
        )
    } else if (showIgnoreListed) {
      sourceMappedStack +=
        '\n' +
        dim(
          frameToString(
            frame.stack.methodName,
            frame.stack.file,
            frame.stack.line1,
            frame.stack.column1
          )
        )
    }
  }

  if (sourceMappedStack === '' && sourceMappedFrames.length > 0) {
    // The `at` marker is important so that Node.js doesn't add square brackets
    // around the stringified error i.e. this results in
    // Error: message
    //   at <ignore-listed frames>
    // instead of
    // [Error: message
    //   at <ignore-listed frames>]
    sourceMappedStack = '\n    at ' + italic('ignore-listed frames')
  }

  return (
    errorName +
    ': ' +
    error.message +
    sourceMappedStack +
    (sourceFrame !== null ? '\n' + sourceFrame : '')
  )
}

/**
 * Returns the name of the third-party package whose code is on top of `error`'s
 * stack, before any frame from code the user owns.
 *
 * Framework frames (Next.js, React, Node.js internals) are skipped. Returns
 * `null` if user code is reached first, i.e. the user's own code triggered the
 * error, or if no frame can be attributed to a package.
 */
export function findThirdPartyPackageInStack(error: Error): string | null {
  // avoid false-positive dynamic i/o warnings e.g. due to usage of `Math.random` in `source-map`.
  return workUnitAsyncStorage.exit(() => {
    const stack = error.stack
    // This Error is captured for attribution. Only use its frames when Next.js
    // formatted the stack without source mapping.
    const recorded =
      stack === undefined ? undefined : getRecordedStack(error, stack)
    if (stack === undefined || recorded === undefined) {
      return null
    }

    const frames = parseStack(stack.slice(recorded.framesStart))
    const sourceMapCache: SourceMapCache = new Map()
    // Frames are ordered from the innermost call outward, so an app callback
    // is visited before the library that invoked it.
    for (const frame of frames) {
      if (
        frame.file === null ||
        frame.file === '<anonymous>' ||
        frame.file.startsWith('node:')
      ) {
        continue
      }
      const sourcemappedFrame = getSourcemappedFrameIfPossible(
        frame as SourcemappableStackFrame,
        sourceMapCache,
        {},
        // Attribution only needs the file, so skip function name recovery.
        undefined
      ).stack
      if (!sourcemappedFrame.ignored) {
        // Code the user owns triggered the error.
        return null
      }
      if (sourcemappedFrame.file !== null) {
        const packageName = getThirdPartyPackageName(sourcemappedFrame.file)
        if (packageName !== null) {
          return packageName
        }
      }
    }
    return null
  })
}

function sourceMapError(
  this: void,
  error: Error,
  inspectOptions: util.InspectOptions
): Error {
  // Setting an undefined `cause` would print `[cause]: undefined`
  const options = error.cause !== undefined ? { cause: error.cause } : undefined

  // Create a new Error object with the source mapping applied and then use native
  // Node.js formatting on the result.
  const newError =
    error instanceof AggregateError
      ? // Preserve AggregateError's `errors` instance property
        new AggregateError(error.errors, error.message, options)
      : new Error(error.message, options)

  // TODO: Ensure `class MyError extends Error {}` prints `MyError` as the name
  newError.stack = parseAndSourceMap(error, inspectOptions)

  for (const key in error) {
    if (!Object.prototype.hasOwnProperty.call(newError, key)) {
      // @ts-expect-error -- We're copying all enumerable properties.
      // So they definitely exist on `this` and obviously have no type on `newError` (yet)
      newError[key] = error[key]
    }
  }

  return newError
}

/**
 * Node.js passes the remaining depth in `depth`. An `AggregateError` keeps its
 * errors in an array. Node.js spends one level of the depth on that array, and
 * one more level on each error in the array. A `cause` costs one level only.
 * This function adds the missing level back, so an `AggregateError` prints its
 * errors at the same nesting as a `cause`. Without it, a `fetch` failure logs
 * `[errors]: [ [Error], [Error] ]` and hides the address and the port of every
 * refused connection.
 *
 * A `depth` of `null` means unlimited, so this function returns it unchanged.
 */
function getInspectDepth(error: Error, depth: number | null): number | null {
  if (depth === null || !(error instanceof AggregateError)) {
    return depth
  }

  return depth + 1
}

export function patchErrorInspectNodeJS(
  errorConstructor: ErrorConstructor
): void {
  const inspectSymbol = Symbol.for('nodejs.util.inspect.custom')

  errorConstructor.prepareStackTrace = prepareUnsourcemappedStackTrace

  // @ts-expect-error -- TODO upstream types
  errorConstructor.prototype[inspectSymbol] = function (
    depth: number | null,
    inspectOptions: util.InspectOptions,
    inspect: typeof util.inspect
  ): string {
    // avoid false-positive dynamic i/o warnings e.g. due to usage of `Math.random` in `source-map`.
    return workUnitAsyncStorage.exit(() => {
      const newError = sourceMapError(this, inspectOptions)

      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      const originalCustomInspect = (newError as any)[inspectSymbol]
      // Prevent infinite recursion.
      // { customInspect: false } would result in `error.cause` not using our inspect.
      Object.defineProperty(newError, inspectSymbol, {
        value: undefined,
        enumerable: false,
        writable: true,
      })
      try {
        return inspect(newError, {
          ...inspectOptions,
          depth: getInspectDepth(newError, depth),
        })
      } finally {
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        ;(newError as any)[inspectSymbol] = originalCustomInspect
      }
    })
  }
}

export function patchErrorInspectEdgeLite(
  errorConstructor: ErrorConstructor
): void {
  const inspectSymbol = Symbol.for('edge-runtime.inspect.custom')

  errorConstructor.prepareStackTrace = prepareUnsourcemappedStackTrace

  // @ts-expect-error -- TODO upstream types
  errorConstructor.prototype[inspectSymbol] = function ({
    format,
  }: {
    format: (...args: unknown[]) => string
  }): string {
    // avoid false-positive dynamic i/o warnings e.g. due to usage of `Math.random` in `source-map`.
    return workUnitAsyncStorage.exit(() => {
      const newError = sourceMapError(this, {})

      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      const originalCustomInspect = (newError as any)[inspectSymbol]
      // Prevent infinite recursion.
      Object.defineProperty(newError, inspectSymbol, {
        value: undefined,
        enumerable: false,
        writable: true,
      })
      try {
        return format(newError)
      } finally {
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        ;(newError as any)[inspectSymbol] = originalCustomInspect
      }
    })
  }
}
