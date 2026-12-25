import type { webpack } from 'next/dist/compiled/webpack/webpack'
import loaderUtils from 'next/dist/compiled/loader-utils3'
import { relative } from 'path'

function formatModule(compiler: webpack.Compiler, resource: string) {
  const relativePath = relative(compiler.context, resource).replace(/\?.+$/, '')
  return loaderUtils.isUrlRequest(relativePath)
    ? loaderUtils.urlToRequest(relativePath)
    : relativePath
}

export function formatModuleTrace(
  compiler: webpack.Compiler,
  moduleTrace: webpack.Module[]
) {
  let importTrace: string[] = []
  let firstExternalModule: webpack.Module | undefined
  let firstExternalResource: string | undefined
  for (let i = moduleTrace.length - 1; i >= 0; i--) {
    const mod = moduleTrace[i]
    if (
      !('resource' in mod) ||
      typeof mod.resource !== 'string' ||
      !mod.resource
    )
      continue

    if (!mod.resource.includes('node_modules/')) {
      importTrace.unshift(formatModule(compiler, mod.resource))
    } else {
      firstExternalModule = mod
      firstExternalResource = mod.resource
      break
    }
  }

  let invalidImportMessage = ''
  if (firstExternalModule && firstExternalResource) {
    const resourceResolveData =
      'resourceResolveData' in firstExternalModule &&
      typeof firstExternalModule.resourceResolveData === 'object' &&
      firstExternalModule.resourceResolveData !== null
        ? firstExternalModule.resourceResolveData
        : undefined
    const descriptionFileData =
      resourceResolveData &&
      'descriptionFileData' in resourceResolveData &&
      typeof resourceResolveData.descriptionFileData === 'object' &&
      resourceResolveData.descriptionFileData !== null
        ? resourceResolveData.descriptionFileData
        : undefined
    const firstExternalPackageName =
      descriptionFileData && 'name' in descriptionFileData
        ? descriptionFileData.name
        : undefined

    if (firstExternalPackageName === 'styled-jsx') {
      invalidImportMessage += `\n\nThe error was caused by using 'styled-jsx' in '${importTrace[0]}'. It only works in a Client Component but none of its parents are marked with "use client", so they're Server Components by default.`
    } else {
      const externalFileParts = firstExternalResource.split('node_modules')
      const formattedExternalFile =
        externalFileParts[externalFileParts.length - 1]

      invalidImportMessage += `\n\nThe error was caused by importing '${formattedExternalFile.slice(
        1
      )}' in '${importTrace[0]}'.`
    }
  }

  return {
    lastInternalFileName: importTrace[0],
    invalidImportMessage,
    formattedModuleTrace: importTrace.map((mod) => '  ' + mod).join('\n'),
  }
}

export function getModuleTrace(
  module: webpack.Module,
  compilation: webpack.Compilation,
  compiler: webpack.Compiler
) {
  // Get the module trace:
  // https://cs.github.com/webpack/webpack/blob/9fcaa243573005d6fdece9a3f8d89a0e8b399613/lib/stats/DefaultStatsFactoryPlugin.js#L414
  const visitedModules = new Set<webpack.Module>()
  const moduleTrace: webpack.Module[] = []

  let current: webpack.Module | null = module
  let isPagesDir = false
  while (current) {
    if (visitedModules.has(current)) break
    if (
      'resource' in current &&
      typeof current.resource === 'string' &&
      /[\\/]pages/.test(current.resource.replace(compiler.context, ''))
    ) {
      isPagesDir = true
    }
    visitedModules.add(current)
    moduleTrace.push(current)
    const origin = compilation.moduleGraph.getIssuer(current)
    if (!origin) break
    current = origin
  }

  return {
    moduleTrace,
    isPagesDir,
  }
}
