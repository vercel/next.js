import { bold, cyan, green, red, yellow } from '../../../../lib/picocolors'
import { SimpleWebpackError } from './simpleWebpackError'
import {
  createOriginalStackFrame,
  getIgnoredSources,
} from '../../../../server/dev/middleware-webpack'
import isInternal from '../../../../shared/lib/is-internal'
import type { webpack } from 'next/dist/compiled/webpack/webpack'
import type { RawSourceMap } from 'next/dist/compiled/source-map08'
import isError from '../../../../lib/is-error'

// Based on https://github.com/webpack/webpack/blob/fcdd04a833943394bbb0a9eeb54a962a24cc7e41/lib/stats/DefaultStatsFactoryPlugin.js#L422-L431
/*
Copyright JS Foundation and other contributors

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
'Software'), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

*/
function getModuleTrace(
  input: webpack.WebpackError,
  compilation: webpack.Compilation
) {
  const visitedModules = new Set<webpack.Module>()
  const moduleTrace: Array<{
    origin: webpack.Module
    module: webpack.Module
  }> = []
  let current = input.module
  while (current) {
    if (visitedModules.has(current)) break // circular (technically impossible, but who knows)
    visitedModules.add(current)
    const origin = compilation.moduleGraph.getIssuer(current)
    if (!origin) break
    moduleTrace.push({ origin, module: current })
    current = origin
  }

  return moduleTrace
}

function sourceMapIgnoreListsEverything(
  sourceMap: RawSourceMap & { ignoreList?: number[] }
): boolean {
  return sourceMap.sources.length === sourceMap.ignoreList?.length
}

async function getSourceFrame(
  input: webpack.WebpackError & { dependencies?: webpack.Dependency[] },
  fileName: string,
  compilation: webpack.Compilation
): Promise<{ frame: string; line1: string; column1: string }> {
  try {
    const loc =
      input.loc || input.dependencies?.map((d) => d.loc).filter(Boolean)[0]
    const module = input.module
    if (!module) {
      return { frame: '', line1: '', column1: '' }
    }
    const originalSource = module.originalSource()
    const sourceMap = originalSource?.map() ?? undefined

    if (sourceMap && loc && 'start' in loc) {
      const moduleId = compilation.chunkGraph.getModuleId(module)

      const result = await createOriginalStackFrame({
        ignoredByDefault: sourceMapIgnoreListsEverything(sourceMap),
        source: {
          type: 'bundle',
          sourceMap,
          ignoredSources: getIgnoredSources(sourceMap),
          compilation,
          moduleId: String(moduleId ?? ''),
          moduleURL: fileName,
        },
        rootDirectory: compilation.options.context!,
        frame: {
          arguments: [],
          file: fileName,
          methodName: '',
          line1: loc.start.line,
          // loc is 0-based but columns in stack frames are 1-based.
          column1: (loc.start.column ?? 0) + 1,
        },
      })

      if (result === null || result.originalStackFrame === null) {
        return {
          column1: '',
          frame: '',
          line1: '',
        }
      }

      const originalStackFrame = result.originalStackFrame
      return {
        frame:
          (!isInternal(originalStackFrame.file)
            ? result.originalCodeFrame
            : null) ?? '',
        line1: originalStackFrame.line1?.toString() ?? '',
        column1: originalStackFrame.column1?.toString() ?? '',
      }
    }
  } catch {}

  return { frame: '', line1: '', column1: '' }
}

function getFormattedFileName(
  fileName: string,
  module: webpack.Module,
  lineNumber?: string,
  column?: string
): string {
  if (
    'loaders' in module &&
    Array.isArray(module.loaders) &&
    module.loaders.find((loader) =>
      /next-font-loader[/\\]index.js/.test(loader.loader)
    )
  ) {
    const query =
      'resourceResolveData' in module &&
      typeof module.resourceResolveData === 'object' &&
      module.resourceResolveData !== null &&
      'query' in module.resourceResolveData &&
      typeof module.resourceResolveData.query === 'string'
        ? module.resourceResolveData.query
        : undefined
    // Parse the query and get the path of the file where the font function was called.
    // provided by next-swc next-transform-font
    return JSON.parse(query!.slice(1)).path
  } else {
    let formattedFileName: string = cyan(fileName)
    if (lineNumber && column) {
      formattedFileName += `:${yellow(lineNumber)}:${yellow(column)}`
    }

    return formattedFileName
  }
}

export async function getNotFoundError(
  compilation: webpack.Compilation,
  input: webpack.WebpackError & {
    error?: unknown
    dependencies?: webpack.Dependency[]
  },
  fileName: string,
  module: webpack.Module
) {
  if (
    input.name !== 'ModuleNotFoundError' &&
    !(
      input.name === 'ModuleBuildError' &&
      /Error: Can't resolve '.+' in /.test(input.message)
    )
  ) {
    return false
  }

  try {
    const { frame, line1, column1 } = await getSourceFrame(
      input,
      fileName,
      compilation
    )

    if (!isError(input.error)) {
      return input
    }

    const errorMessage = input.error.message
      .replace(/ in '.*?'/, '')
      .replace(/Can't resolve '(.*)'/, `Can't resolve '${green('$1')}'`)

    const importTrace = () => {
      const moduleTrace = getModuleTrace(input, compilation)
        .map(({ origin }) =>
          origin.readableIdentifier(compilation.requestShortener)
        )
        .filter(
          (name) =>
            name &&
            !/next-(app|middleware|client-pages|route|flight-(client|server|client-entry))-loader/.test(
              name
            ) &&
            !/css-loader.+\.js/.test(name)
        )
      if (moduleTrace.length === 0) return ''

      return `\nImport trace for requested module:\n${moduleTrace.join('\n')}`
    }

    let message =
      red(bold('Module not found')) +
      `: ${errorMessage}` +
      '\n' +
      frame +
      (frame !== '' ? '\n' : '') +
      '\nhttps://nextjs.org/docs/messages/module-not-found\n' +
      importTrace()

    const formattedFileName = getFormattedFileName(
      fileName,
      module,
      line1,
      column1
    )

    return new SimpleWebpackError(formattedFileName, message)
  } catch (err) {
    // Don't fail on failure to resolve sourcemaps
    return input
  }
}

export async function getImageError(
  compilation: webpack.Compilation,
  input: webpack.WebpackError,
  err: Error
): Promise<SimpleWebpackError | false> {
  if (err.name !== 'InvalidImageFormatError') {
    return false
  }

  const moduleTrace = getModuleTrace(input, compilation)
  const { origin, module } = moduleTrace[0] || {}
  if (
    !origin ||
    !module ||
    !('rawRequest' in origin) ||
    typeof origin.rawRequest !== 'string' ||
    !('rawRequest' in module) ||
    typeof module.rawRequest !== 'string'
  ) {
    return false
  }
  const page = origin.rawRequest.replace(/^private-next-pages/, './pages')
  const importedFile = module.rawRequest
  const source = origin.originalSource()!.buffer().toString('utf8')
  let lineNumber = -1
  source.split('\n').some((line) => {
    lineNumber++
    return line.includes(importedFile)
  })
  return new SimpleWebpackError(
    `${cyan(page)}:${yellow(lineNumber.toString())}`,
    red(bold('Error')).concat(
      `: Image import "${importedFile}" is not a valid image file. The image may be corrupted or an unsupported format.`
    )
  )
}
