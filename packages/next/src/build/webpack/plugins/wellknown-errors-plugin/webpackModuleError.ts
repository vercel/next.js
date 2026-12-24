import { readFileSync } from 'fs'
import * as path from 'path'
import type { webpack } from 'next/dist/compiled/webpack/webpack'

import { getBabelError } from './parseBabel'
import { getCssError } from './parseCss'
import { getScssError } from './parseScss'
import { getNotFoundError, getImageError } from './parseNotFoundError'
import isError from '../../../../lib/is-error'
import { getNextFontError } from './parseNextFontError'
import { getNextAppLoaderError } from './parseNextAppLoaderError'
import { getNextInvalidImportError } from './parseNextInvalidImportError'

function getFileData(
  compilation: webpack.Compilation,
  m: webpack.Module
): [string, string | null] {
  let resolved: string
  let ctx: string | null = compilation.compiler?.context ?? null
  if (ctx !== null && 'resource' in m && typeof m.resource === 'string') {
    const res = path.relative(ctx, m.resource).replace(/\\/g, path.posix.sep)
    resolved = res.startsWith('.') ? res : `.${path.posix.sep}${res}`
  } else {
    const requestShortener = compilation.requestShortener
    if (typeof m?.readableIdentifier === 'function') {
      resolved = m.readableIdentifier(requestShortener)
    } else {
      resolved =
        ('request' in m && typeof m.request === 'string'
          ? m.request
          : undefined) ??
        ('userRequest' in m && typeof m.userRequest === 'string'
          ? m.userRequest
          : '')
    }
  }

  if (resolved) {
    let content: string | null = null
    try {
      content = readFileSync(
        ctx ? path.resolve(ctx, resolved) : resolved,
        'utf8'
      )
    } catch {}
    return [resolved, content]
  }

  return ['<unknown>', null]
}

export async function getModuleBuildError(
  compiler: webpack.Compiler,
  compilation: webpack.Compilation,
  input: webpack.WebpackError & {
    error?: unknown
    dependencies?: webpack.Dependency[]
  }
): Promise<webpack.WebpackError | false> {
  if (!(
    typeof input === 'object' &&
    (input?.name === 'ModuleBuildError' ||
      input?.name === 'ModuleNotFoundError') &&
    input.module &&
    isError(input.error)
  )) {
    return false
  }

  const err: Error = input.error
  const module = input.module as webpack.NormalModule
  const [sourceFilename, sourceContent] = getFileData(compilation, input.module)

  const notFoundError = await getNotFoundError(
    compilation,
    input,
    sourceFilename,
    module
  )
  if (notFoundError !== false) {
    return notFoundError
  }

  const imageError = await getImageError(compilation, input, err)
  if (imageError !== false) {
    return imageError
  }

  const babel = getBabelError(sourceFilename, err)
  if (babel !== false) {
    return babel
  }

  const css = getCssError(sourceFilename, err)
  if (css !== false) {
    return css
  }

  const scss = getScssError(sourceFilename, sourceContent, err)
  if (scss !== false) {
    return scss
  }

  const nextFont = getNextFontError(err, module)
  if (nextFont !== false) {
    return nextFont
  }

  const nextAppLoader = getNextAppLoaderError(err, module, compiler)
  if (nextAppLoader !== false) {
    return nextAppLoader
  }

  const invalidImportError = getNextInvalidImportError(
    err,
    module,
    compilation,
    compiler
  )
  if (invalidImportError !== false) {
    return invalidImportError
  }

  return false
}
