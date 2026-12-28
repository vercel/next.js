import ts from 'typescript'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

function skipParentheses(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node)) node = node.expression
  return node
}

function isFunction(node: ts.Expression | undefined): boolean {
  if (!node) return false
  node = skipParentheses(node)
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node)
}

function getModuleId(node: ts.Expression): string | undefined {
  if (ts.isNumericLiteral(node) || ts.isStringLiteral(node)) return node.text
  return undefined
}

/** The elements of the array a `(() => { "use strict"; return [...] })()` grouping returns. */
function getReturnedArray(
  node: ts.Expression
): ts.NodeArray<ts.Expression> | undefined {
  if (!ts.isCallExpression(node) || node.arguments.length > 0) return
  const callee = skipParentheses(node.expression)
  if (!ts.isArrowFunction(callee) && !ts.isFunctionExpression(callee)) return
  if (ts.isArrayLiteralExpression(callee.body)) return callee.body.elements
  if (!ts.isBlock(callee.body)) return
  for (const statement of callee.body.statements) {
    if (
      ts.isReturnStatement(statement) &&
      statement.expression &&
      ts.isArrayLiteralExpression(statement.expression)
    ) {
      return statement.expression.elements
    }
  }
}

/** Collects the ids of `id, factory` pairs, also from nested lists and objects. */
function collectModuleIds(
  elements: ts.NodeArray<ts.Expression>,
  ids: Set<string>
) {
  for (let i = 0; i < elements.length; i++) {
    const element = skipParentheses(elements[i])
    const id = getModuleId(element)
    if (id !== undefined && isFunction(elements[i + 1])) {
      ids.add(id)
      i++
      continue
    }
    const returned = getReturnedArray(element)
    if (returned) {
      collectModuleIds(returned, ids)
    } else if (ts.isArrayLiteralExpression(element)) {
      collectModuleIds(element.elements, ids)
    } else if (ts.isObjectLiteralExpression(element)) {
      for (const property of element.properties) {
        if (
          ts.isPropertyAssignment(property) &&
          isFunction(property.initializer) &&
          (ts.isIdentifier(property.name) ||
            ts.isStringLiteral(property.name) ||
            ts.isNumericLiteral(property.name))
        ) {
          ids.add(property.name.text)
        }
      }
    }
  }
}

/**
 * Returns the module ids a Turbopack chunk registers with `TURBOPACK.push([...])`. The source is
 * only parsed, never run, so a fetched response can't run code in the test process.
 */
function getChunkModuleIds(source: string): Set<string> {
  const sourceFile = ts.createSourceFile(
    'chunk.js',
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ false,
    ts.ScriptKind.JS
  )
  const ids = new Set<string>()
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'push' &&
      node.expression.expression.getText(sourceFile).includes('TURBOPACK') &&
      node.arguments.length > 0 &&
      ts.isArrayLiteralExpression(node.arguments[0])
    ) {
      collectModuleIds(node.arguments[0].elements, ids)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return ids
}

// The assertions read Turbopack's chunk format.
// @force-gate turbopack
describe('shared-entry-chunk-groups', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function getInitialScripts(pathname: string) {
    const $ = await next.render$(pathname)
    const srcs = $('script[src]')
      .map((_, el) => $(el).attr('src'))
      .get()
      .filter((src) => /\/_next\/static\/.*chunks\/[^/]+\.js/.test(src))
    return Promise.all(
      [...new Set(srcs)].map(async (src) => {
        const res = await next.fetch(src)
        expect(res.status).toBe(200)
        const source = await res.text()
        return {
          src,
          source,
          moduleIds: getChunkModuleIds(source),
        }
      })
    )
  }

  it.each(['/', '/other'])(
    'does not load a module in more than one initial chunk on %s',
    async (pathname) => {
      const scripts = await getInitialScripts(pathname)

      const moduleCount = scripts.reduce(
        (count, { moduleIds }) => count + moduleIds.size,
        0
      )
      // The chunks were parsed, and `/_app`'s own module is loaded with the page.
      expect(moduleCount).toBeGreaterThan(0)
      expect(
        scripts.some(({ source }) => source.includes('shared-entry-app-marker'))
      ).toBe(true)

      // `/_app` is loaded before every page, so the page's own chunks must not repeat the
      // client runtime modules (React, React DOM, the Next.js client) that `/_app` loads too.
      const chunksByModule = new Map<string, string[]>()
      for (const { src, moduleIds } of scripts) {
        for (const id of moduleIds) {
          chunksByModule.set(id, [...(chunksByModule.get(id) ?? []), src])
        }
      }
      const duplicated = [...chunksByModule].filter(
        ([, chunks]) => chunks.length > 1
      )
      expect(duplicated).toEqual([])
    }
  )

  it('hydrates the page', async () => {
    const browser = await next.browser('/other')
    expect(await browser.elementByCss('#app-label').text()).toBe(
      'shared-entry-app-marker'
    )
    await retry(async () => {
      expect(await browser.elementByCss('#lazy').text()).toBe('lazy loaded')
    })
    await browser.elementByCss('#counter').click()
    await retry(async () => {
      expect(await browser.elementByCss('#counter').text()).toBe('other 1')
    })
  })
})
