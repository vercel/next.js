import { AsyncLocalStorage } from 'async_hooks'
import fs from 'fs'
import os from 'os'
import path from 'path'
import url from 'url'
import util from 'util'
import { SourceMapGenerator } from 'next/dist/compiled/source-map08'
import type { ModernSourceMapPayload } from './lib/source-maps'

// Recovering original function names from source maps relies on exact
// generated code shapes, so these cases pin down both what is renamed and what
// must be left alone.
describe('patchErrorInspectNodeJS function name recovery', () => {
  const inspectSymbol = Symbol.for('nodejs.util.inspect.custom')
  const bundlerFindSourceMapSymbol = Symbol.for('next.dev.bundlerFindSourceMap')
  const originalPrepareStackTrace = Error.prepareStackTrace
  const originalInspect = Object.getOwnPropertyDescriptor(
    Error.prototype,
    inspectSymbol
  )
  const globalWithBundler = globalThis as typeof globalThis & {
    [bundlerFindSourceMapSymbol]?: unknown
  }
  const originalBundlerFindSourceMap =
    globalWithBundler[bundlerFindSourceMapSymbol]

  const sourceMaps = new Map<string, ModernSourceMapPayload>()
  let tmpDir: string

  beforeAll(async () => {
    // `async-local-storage.ts` needs `AsyncLocalStorage` on `globalThis` at
    // import time.
    // @ts-expect-error -- not declared on globalThis
    globalThis.AsyncLocalStorage ??= AsyncLocalStorage
    const { patchErrorInspectNodeJS, setBundlerFindSourceMapImplementation } =
      await import('./patch-error-inspect')
    // Only the Error of this test file's realm is patched.
    patchErrorInspectNodeJS(Error)
    // Frames are looked up by their `file://` URL.
    setBundlerFindSourceMapImplementation((sourceURL) =>
      sourceMaps.get(sourceURL)
    )
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-error-inspect-'))
  })

  afterAll(() => {
    Error.prepareStackTrace = originalPrepareStackTrace
    if (originalInspect) {
      // Restores the inspect hook that `patchErrorInspectNodeJS` replaced.
      // eslint-disable-next-line no-extend-native
      Object.defineProperty(Error.prototype, inspectSymbol, originalInspect)
    } else {
      // @ts-expect-error -- not declared on Error
      delete Error.prototype[inspectSymbol]
    }
    globalWithBundler[bundlerFindSourceMapSymbol] = originalBundlerFindSourceMap
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  let fileCount = 0

  /**
   * Evaluates single-line "minified" `code`, which must evaluate to a function
   * that throws, with a source map that maps the original name `OriginalName`
   * at the first occurrence of `nameAt`, and returns the inspected error.
   */
  async function inspectThrownError(
    code: string,
    nameAt: string
  ): Promise<string> {
    const filename = path.join(tmpDir, `chunk-${fileCount++}.js`)
    const map = new SourceMapGenerator({ file: path.basename(filename) })
    const nameColumn = code.indexOf(nameAt)
    const throwColumn = code.indexOf('throw')
    if (nameColumn === -1 || throwColumn === -1) {
      throw new Error(`Invalid test case: ${code}`)
    }
    map.addMapping({
      generated: { line: 1, column: nameColumn },
      original: { line: 1, column: 15 },
      source: 'original.js',
      name: 'OriginalName',
    })
    map.addMapping({
      generated: { line: 1, column: throwColumn },
      original: { line: 2, column: 2 },
      source: 'original.js',
    })
    sourceMaps.set(
      url.pathToFileURL(filename).toString(),
      map.toJSON() as ModernSourceMapPayload
    )
    // The generated code is read from disk to validate names.
    const source = `${code}\n//# sourceURL=${filename}\n`
    fs.writeFileSync(filename, source)
    // Indirect eval runs the code in this realm without transforming it, and
    // `sourceURL` gives its frames the file name. The code is a test fixture.
    // eslint-disable-next-line no-eval
    const indirectEval = eval
    const throwingFunction = indirectEval(source)
    try {
      await throwingFunction({})
    } catch (error) {
      return util.inspect(error)
    }
    throw new Error('Expected the function to throw')
  }

  it('restores the name of a minified function declaration', async () => {
    expect(
      await inspectThrownError(
        '(function(){function a(){throw Error("x")}return a})()',
        'a(){'
      )
    ).toContain('at OriginalName (')
  })

  it.each([
    [
      'without parameters',
      '(function(){let g=async function(){throw Error("x")};return g})()',
      '){throw',
    ],
    [
      'with a destructured parameter',
      '(function(){let g=function({b}){throw Error("x")};return g})()',
      '{b}',
    ],
  ])(
    'restores the name of an anonymous function bound to the minified name %s',
    async (_, code, nameAt) => {
      expect(await inspectThrownError(code, nameAt)).toContain(
        'at OriginalName ('
      )
    }
  )

  it.each([
    [
      'a function head that is not bound to the frame name (object property)',
      '(function(){let o={g:function(){throw Error("x")}};return o.g})()',
      '){throw',
      'g',
    ],
    [
      'a function head that is not bound to the frame name (property assignment)',
      '(function(){let o={};o.g=function(){throw Error("x")};return o.g})()',
      '){throw',
      'o.g',
    ],
    [
      'a plain identifier parameter',
      '(function(){let g=function(b){throw Error("x"+b)};return g})()',
      'b){throw',
      'g',
    ],
    [
      'a non-ASCII identifier parameter',
      '(function(){let g=function(\u03c0){throw Error("x"+\u03c0)};return g})()',
      '\u03c0){throw',
      'g',
    ],
    [
      'a function name that does not match the frame name',
      '(function(){function a(){throw Error("x")}let g=a;return g})()',
      'g=a',
      'a',
    ],
  ])('ignores a name mapping in %s', async (_, code, nameAt, frameName) => {
    const inspected = await inspectThrownError(code, nameAt)
    // The frame is source-mapped, only its name is left alone.
    expect(inspected).toContain('original.js:2:3')
    expect(inspected).not.toContain('OriginalName')
    expect(inspected).toMatch(
      new RegExp(`at (?:Object\\.)?${frameName.replace('.', '\\.')} \\(`)
    )
  })
})
