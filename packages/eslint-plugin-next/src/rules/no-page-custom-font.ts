import { defineRule } from '../utils/define-rule'
import NodeAttributes from '../utils/node-attributes'
import { getRootDirs } from '../utils/get-root-dirs'
import { realpathSync } from 'fs'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'path'
import type { AST, Rule } from 'eslint'

const url = 'https://nextjs.org/docs/messages/no-page-custom-font'

function tryRealpath(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch {
    const parent = dirname(filePath)
    if (parent === filePath) {
      return filePath
    }
    const realParent = tryRealpath(parent)
    return realParent === parent
      ? filePath
      : join(realParent, basename(filePath))
  }
}

function isAppRouterRelativePath(
  pathFromRoot: string,
  hasConfiguredRootDir: boolean
): boolean {
  if (pathFromRoot.startsWith('src/app/')) {
    return true
  }

  if (!pathFromRoot.startsWith('app/')) {
    return false
  }

  // Without `settings.next.rootDir`, `app/pages/...` or `app/src/pages/...`
  // may be a nested Pages Router project in a folder named `app` linted from
  // a parent dir, so keep its diagnostics. When `rootDir` is configured,
  // `app/` is known to be the App Router directory even for a `pages` segment.
  if (!hasConfiguredRootDir) {
    const pathFromApp = pathFromRoot.slice('app/'.length)
    if (
      pathFromApp.startsWith('pages/') ||
      pathFromApp.startsWith('src/pages/')
    ) {
      return false
    }
  }

  return true
}

/**
 * Whether the linted file is inside the App Router `app` (or `src/app`)
 * directory of a Next.js root dir (`settings.next.rootDir`, or the ESLint cwd).
 */
function isInAppDir(context: Rule.RuleContext) {
  const filename = resolve(context.cwd, context.filename)
  const nextSettings: { rootDir?: string | string[] } =
    context.settings.next || {}
  const hasConfiguredRootDir =
    typeof nextSettings.rootDir === 'string' ||
    Array.isArray(nextSettings.rootDir)

  let realFilename: string | undefined

  return getRootDirs(context).some((rootDir) => {
    const resolvedRoot = resolve(context.cwd, rootDir)
    const rawRelative = relative(resolvedRoot, filename)
    // Normalize Windows separators.
    const pathFromRoot = rawRelative.replace(/\\/g, '/')

    if (isAppRouterRelativePath(pathFromRoot, hasConfiguredRootDir)) {
      return true
    }

    // If the direct comparison landed outside `resolvedRoot`, retry after
    // resolving symlinks (e.g. `/var/...` vs `/private/var/...` on macOS).
    if (
      rawRelative === '..' ||
      pathFromRoot.startsWith('../') ||
      isAbsolute(rawRelative)
    ) {
      const realRoot = tryRealpath(resolvedRoot)
      realFilename ??= tryRealpath(filename)
      if (realRoot !== resolvedRoot || realFilename !== filename) {
        const realPathFromRoot = relative(realRoot, realFilename).replace(
          /\\/g,
          '/'
        )
        return isAppRouterRelativePath(realPathFromRoot, hasConfiguredRootDir)
      }
    }

    return false
  })
}

function isIdentifierMatch(id1, id2) {
  return (id1 === null && id2 === null) || (id1 && id2 && id1.name === id2.name)
}

export default defineRule({
  meta: {
    docs: {
      description: 'Prevent page-only custom fonts.',
      recommended: true,
      url,
    },
    type: 'problem',
    schema: [],
  },
  create(context) {
    const { sourceCode } = context
    const paths = context.filename.split('pages')
    const page = paths[paths.length - 1]

    if (!page) {
      return {}
    }

    const is_Document =
      page.startsWith(`${sep}_document`) ||
      page.startsWith(`${posix.sep}_document`)

    let inAppDir: boolean | undefined
    let documentImportName
    let localDefaultExportId
    let exportDeclarationType

    return {
      ImportDeclaration(node) {
        if (node.source.value === 'next/document') {
          const documentImport = node.specifiers.find(
            ({ type }) => type === 'ImportDefaultSpecifier'
          )
          if (documentImport && documentImport.local) {
            documentImportName = documentImport.local.name
          }
        }
      },

      ExportDefaultDeclaration(node) {
        exportDeclarationType = node.declaration.type

        if (node.declaration.type === 'FunctionDeclaration') {
          localDefaultExportId = node.declaration.id
          return
        }

        if (
          node.declaration.type === 'ClassDeclaration' &&
          node.declaration.superClass &&
          'name' in node.declaration.superClass &&
          node.declaration.superClass.name === documentImportName
        ) {
          localDefaultExportId = node.declaration.id
        }
      },

      JSXOpeningElement(node) {
        if (node.name.name !== 'link') {
          return
        }

        const ancestors = sourceCode.getAncestors(node)

        // if `export default <name>` is further down within the file after the
        // currently traversed component, then `localDefaultExportName` will
        // still be undefined
        if (!localDefaultExportId) {
          // find the top level of the module
          const program = ancestors.find(
            (ancestor) => ancestor.type === 'Program'
          ) as AST.Program

          // go over each token to find the combination of `export default <name>`
          for (let i = 0; i <= program.tokens.length - 1; i++) {
            if (localDefaultExportId) {
              break
            }

            const token = program.tokens[i]

            if (token.type === 'Keyword' && token.value === 'export') {
              const nextToken = program.tokens[i + 1]

              if (
                nextToken &&
                nextToken.type === 'Keyword' &&
                nextToken.value === 'default'
              ) {
                const maybeIdentifier = program.tokens[i + 2]

                if (maybeIdentifier && maybeIdentifier.type === 'Identifier') {
                  localDefaultExportId = { name: maybeIdentifier.value }
                }
              }
            }
          }
        }

        const parentComponent = ancestors.find((ancestor) => {
          // export default class ... extends ...
          if (exportDeclarationType === 'ClassDeclaration') {
            return (
              ancestor.type === exportDeclarationType &&
              'superClass' in ancestor &&
              ancestor.superClass &&
              'name' in ancestor.superClass &&
              ancestor.superClass.name === documentImportName
            )
          }

          if ('id' in ancestor) {
            // export default function ...
            if (exportDeclarationType === 'FunctionDeclaration') {
              return (
                ancestor.type === exportDeclarationType &&
                isIdentifierMatch(ancestor.id, localDefaultExportId)
              )
            }

            // function ...() {} export default ...
            // class ... extends ...; export default ...
            return isIdentifierMatch(ancestor.id, localDefaultExportId)
          }

          return false
        })

        // file starts with _document and this <link /> is within the default export
        if (is_Document && parentComponent) {
          return
        }

        const attributes = new NodeAttributes(node)
        if (!attributes.has('href') || !attributes.hasValue('href')) {
          return
        }

        const hrefValue = attributes.value('href')
        const isGoogleFont =
          typeof hrefValue === 'string' &&
          hrefValue.startsWith('https://fonts.googleapis.com/css')

        if (isGoogleFont) {
          // Defer `isInAppDir` until a Google Fonts `<link>` is found so files
          // without font links never run `getRootDirs` (`fast-glob`).
          if (inAppDir === undefined) {
            inAppDir = isInAppDir(context)
          }
          if (inAppDir) {
            return
          }

          const end = `This is discouraged. See: ${url}`

          const message = is_Document
            ? `Using \`<link />\` outside of \`<Head>\` will disable automatic font optimization. ${end}`
            : `Custom fonts not added in \`pages/_document.js\` will only load for a single page. ${end}`

          context.report({
            node,
            message,
          })
        }
      },
    }
  },
})
