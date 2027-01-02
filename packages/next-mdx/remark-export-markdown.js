// Used when `experimental.acceptMarkdown` is enabled: exports an MDX page's
// original source as `markdown`, so Next.js can serve it to requests that
// prefer `Accept: text/markdown`. A `markdown` export written by the author
// takes precedence, and the plugin then leaves the module unchanged. So does
// any other top-level `markdown` binding (an import or a local), which would
// otherwise be declared twice; such a page has no alternate.
//
// Only page files (`page.mdx`, `page.md`, ...) get the export: Next.js only
// reads `markdown` from pages, and embedding the source in MDX imported as a
// component would ship it in that component's bundles.

const path = require('node:path')

function isPageFile(file) {
  if (!file.path) return false
  const { name } = path.parse(file.path)
  return name === 'page'
}

// Whether a declaration binding pattern binds `name`, including destructuring
// (`const { markdown } = ...`, `const [markdown] = ...`).
function bindsName(pattern, name) {
  if (!pattern) return false
  switch (pattern.type) {
    case 'Identifier':
      return pattern.name === name
    case 'ObjectPattern':
      return pattern.properties.some((p) =>
        bindsName(p.type === 'RestElement' ? p.argument : p.value, name)
      )
    case 'ArrayPattern':
      return pattern.elements.some((e) => bindsName(e, name))
    case 'RestElement':
      return bindsName(pattern.argument, name)
    case 'AssignmentPattern':
      return bindsName(pattern.left, name)
    default:
      return false
  }
}

// Whether a top-level statement exports `markdown` or declares a `markdown`
// binding. Either way the plugin must not add its own: an exported one is the
// authored alternate, and any other binding would be declared twice.
function declaresMarkdown(statement) {
  switch (statement.type) {
    case 'ExportNamedDeclaration':
      if (statement.declaration) return declaresMarkdown(statement.declaration)
      return (statement.specifiers ?? []).some(
        (s) => (s.exported?.name ?? s.exported?.value) === 'markdown'
      )
    case 'ExportDefaultDeclaration':
      return false
    case 'FunctionDeclaration':
    case 'ClassDeclaration':
      return statement.id?.name === 'markdown'
    case 'VariableDeclaration':
      return statement.declarations.some((d) => bindsName(d.id, 'markdown'))
    case 'ImportDeclaration':
      return statement.specifiers.some((s) => s.local?.name === 'markdown')
    default:
      return false
  }
}

module.exports = function remarkExportMarkdown() {
  return (tree, file) => {
    if (!isPageFile(file)) return

    const declared = tree.children.some(
      (node) =>
        node.type === 'mdxjsEsm' &&
        node.data?.estree?.body?.some(declaresMarkdown)
    )
    if (declared) return

    const source = String(file.value)
    const raw = JSON.stringify(source)
    tree.children.unshift({
      type: 'mdxjsEsm',
      value: `export const markdown = ${raw}`,
      data: {
        estree: {
          type: 'Program',
          sourceType: 'module',
          body: [
            {
              type: 'ExportNamedDeclaration',
              specifiers: [],
              source: null,
              declaration: {
                type: 'VariableDeclaration',
                kind: 'const',
                declarations: [
                  {
                    type: 'VariableDeclarator',
                    id: { type: 'Identifier', name: 'markdown' },
                    init: { type: 'Literal', value: source, raw },
                  },
                ],
              },
            },
          ],
        },
      },
    })
  }
}
