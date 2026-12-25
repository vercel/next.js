import type { webpack } from 'next/dist/compiled/webpack/webpack'
import { SimpleWebpackError } from './simpleWebpackError'

export function getNextFontError(
  err: Error,
  module: webpack.Module
): SimpleWebpackError | false {
  try {
    if (
      !('loaders' in module) ||
      !Array.isArray(module.loaders) ||
      !module.loaders.find((loader) =>
        /next-font-loader[/\\]index.js/.test(loader.loader)
      )
    ) {
      return false
    }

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
    const file = JSON.parse(query!.slice(1)).path

    if (err.name === 'NextFontError') {
      // Known error thrown by @next/font, display the error message
      return new SimpleWebpackError(
        file,
        `\`next/font\` error:\n${err.message}`
      )
    } else {
      // Unknown error thrown by @next/font
      return new SimpleWebpackError(
        file,
        `An error occurred in \`next/font\`.\n\n${err.stack}`
      )
    }
  } catch {
    return false
  }
}
