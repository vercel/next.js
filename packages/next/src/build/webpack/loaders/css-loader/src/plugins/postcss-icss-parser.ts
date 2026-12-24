import type { Root } from 'postcss'
import {
  extractICSS,
  replaceValueSymbols,
  replaceSymbols,
} from 'next/dist/compiled/icss-utils'

import { normalizeUrl, resolveRequests, requestify } from '../utils'

const plugin = (options: {
  imports: {
    type: string
    importName: string
    url: string
    icss: boolean
    index: number
  }[]
  api: {
    importName: string
    dedupe: boolean
    index: number
  }[]
  replacements: {
    replacementName: string
    importName: string
    localName?: string
    hash?: string
    needQuotes?: boolean
  }[]
  exports: {
    name: string
    value: string | Record<string, string | number | undefined>
  }[]
  context: string
  rootContext: string
  resolver: (context: string, request: string) => Promise<string>
  urlHandler: (url: string) => string
}) => {
  return {
    postcssPlugin: 'postcss-icss-parser',
    async OnceExit(root: Root) {
      const importReplacements = Object.create(null)
      const { icssImports, icssExports } = extractICSS(root)
      const imports = new Map()
      const tasks = []

      for (const url in icssImports) {
        const tokens = icssImports[url]

        if (Object.keys(tokens).length === 0) {
          continue
        }

        let normalizedUrl = url
        let prefix = ''

        const queryParts = normalizedUrl.split('!')

        if (queryParts.length > 1) {
          normalizedUrl = queryParts.pop()!
          prefix = queryParts.join('!')
        }

        const request = requestify(
          normalizeUrl(normalizedUrl, true),
          options.rootContext
        )
        const doResolve = async () => {
          const { resolver, context } = options
          const resolvedUrl = await resolveRequests(resolver, context, [
            ...new Set([normalizedUrl, request]),
          ])

          if (!resolvedUrl) {
            return
          }

          return { url: resolvedUrl, prefix, tokens }
        }

        tasks.push(doResolve())
      }

      const results = await Promise.all(tasks)

      for (let index = 0; index <= results.length - 1; index++) {
        const item = results[index]

        if (!item) {
          continue
        }

        const newUrl = item.prefix ? `${item.prefix}!${item.url}` : item.url
        const importKey = newUrl
        let importName = imports.get(importKey)

        if (!importName) {
          importName = `___CSS_LOADER_ICSS_IMPORT_${imports.size}___`
          imports.set(importKey, importName)

          options.imports.push({
            type: 'icss_import',
            importName,
            url: options.urlHandler(newUrl),
            icss: true,
            index,
          })

          options.api.push({ importName, dedupe: true, index })
        }

        for (const [replacementIndex, token] of Object.keys(
          item.tokens
        ).entries()) {
          const replacementName = `___CSS_LOADER_ICSS_IMPORT_${index}_REPLACEMENT_${replacementIndex}___`
          const localName = item.tokens[token]

          importReplacements[token] = replacementName

          options.replacements.push({ replacementName, importName, localName })
        }
      }

      if (Object.keys(importReplacements).length > 0) {
        replaceSymbols(root, importReplacements)
      }

      for (const name of Object.keys(icssExports)) {
        const value = replaceValueSymbols(icssExports[name], importReplacements)

        options.exports.push({ name, value })
      }
    },
  }
}

plugin.postcss = true

export default plugin
