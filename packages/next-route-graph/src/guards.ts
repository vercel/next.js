import ts from 'typescript'
import type { Analysis } from './analysis'
import type { GuardFamily } from './analysis'
import type { Definition } from './project'

// undefined means this path cannot continue. All continuing paths must have
// completed the guard for a later sink to be protected.
type State = boolean | undefined
function merge(left: State, right: State): State {
  if (left === undefined) return right
  if (right === undefined) return left
  return left && right
}

function checkFamily(
  a: Analysis,
  name: string,
  family: GuardFamily,
  entry: Definition
) {
  const guards = new Set(family.guards ?? [])
  const sinks = new Set(family.sinks ?? [])
  const active = new Set<Definition>()

  function run(
    fn: Definition,
    initial: boolean,
    first?: ts.CallExpression
  ): State {
    if (active.has(fn)) return initial
    active.add(fn)
    let returned: State
    function visit(node: ts.Node, state: State): State {
      if (state === undefined || ts.isFunctionLike(node)) return state
      if (ts.isBlock(node)) {
        for (const stmt of node.statements) state = visit(stmt, state)
        return state
      }
      if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
        const afterTest = visit(
          ts.isIfStatement(node) ? node.expression : node.condition,
          state
        )
        if (ts.isConditionalExpression(node))
          return merge(
            visit(node.whenTrue, afterTest),
            visit(node.whenFalse, afterTest)
          )
        return merge(
          visit(node.thenStatement, afterTest),
          node.elseStatement ? visit(node.elseStatement, afterTest) : afterTest
        )
      }
      if (ts.isReturnStatement(node)) {
        returned = merge(
          returned,
          node.expression ? visit(node.expression, state) : state
        )
        return
      }
      if (ts.isThrowStatement(node)) {
        visit(node.expression, state)
        return
      }
      if (
        ts.isBinaryExpression(node) &&
        [
          ts.SyntaxKind.AmpersandAmpersandToken,
          ts.SyntaxKind.BarBarToken,
          ts.SyntaxKind.QuestionQuestionToken,
        ].includes(node.operatorToken.kind)
      ) {
        const afterLeft = visit(node.left, state)
        return merge(afterLeft, visit(node.right, afterLeft))
      }
      if (ts.isIterationStatement(node, false) || ts.isSwitchStatement(node)) {
        // A loop can execute zero times and a switch can take another case.
        // Inspect the bodies for sinks without promoting their guards.
        if (ts.isSwitchStatement(node)) {
          const afterTest = visit(node.expression, state)
          for (const clause of node.caseBlock.clauses) visit(clause, afterTest)
        } else {
          ts.forEachChild(node, (child) => {
            visit(child, state)
          })
        }
        return state
      }
      if (ts.isTryStatement(node)) {
        const completed = visit(node.tryBlock, state)
        const caught = node.catchClause
          ? visit(node.catchClause.block, state)
          : undefined
        return node.finallyBlock
          ? visit(node.finallyBlock, merge(completed, caught))
          : merge(completed, caught)
      }
      if (ts.isCallExpression(node)) {
        state = visit(node.expression, state)
        for (const arg of node.arguments) state = visit(arg, state)
        if (state === undefined) return
        const target = a.child(node)
        if (!target) return state
        const selector = a.selector(target)
        const isAsync = ts
          .getModifiers(target)
          ?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
        const settled =
          !isAsync ||
          ts.isAwaitExpression(node.parent) ||
          ts.isReturnStatement(node.parent)
        if (guards.has(selector)) return state || settled
        if (sinks.has(selector) && !state) {
          a.report(
            'no-unguarded-sink',
            'warn',
            first ?? node,
            'Entry reaches ' + selector + ' before the ' + name + ' guard.'
          )
          return state
        }
        const afterCall = run(target, state, first ?? node)
        return settled ? afterCall : state
      }
      ts.forEachChild(node, (n) => {
        state = visit(n, state)
      })
      return state
    }
    const done = visit(fn.body, initial)
    active.delete(fn)
    return merge(done, returned)
  }
  run(entry, false)
}

export function guardRules(a: Analysis) {
  const setting = a.settings['no-unguarded-sink']
  if (!setting || typeof setting === 'string') return
  for (const [name, family] of Object.entries(setting.families ?? {})) {
    for (const fn of a.functions) {
      const route = a.route(fn)
      let role
      if (a.action(fn)) role = 'next-server-action'
      else if (route?.kind === 'handler' && a.exported(fn))
        role = 'next-route-handler'
      else if (
        route?.kind === 'page' &&
        a.project.defaultExport(fn.getSourceFile().fileName) === fn
      )
        role = 'next-page-component'
      const entries = family.entries
      if (!role || (entries?.roles && !entries.roles.includes(role))) continue
      const file = a.filePath(fn)
      if (entries?.scopes && !entries.scopes.some((s) => file.startsWith(s)))
        continue
      if (entries?.exclude?.some((s) => file.startsWith(s))) continue
      checkFamily(a, name, family, fn)
    }
  }
}
