import ts from 'typescript'
import type { Analysis } from './analysis'
import { constant } from './analysis'
import type { Definition } from './project'

function throws(s: ts.Statement | undefined): boolean {
  if (!s) return false
  if (ts.isBlock(s)) return throws(s.statements[0])
  return ts.isThrowStatement(s)
}

function rejects(
  a: Analysis,
  fn: Definition,
  values: (string | undefined)[],
  seen: Set<Definition>
): boolean {
  if (seen.has(fn) || !ts.isBlock(fn.body)) return false
  seen.add(fn)
  function value(expr: ts.Expression) {
    if (ts.isIdentifier(expr)) {
      const sym = a.checker.getSymbolAtLocation(expr)
      const i = fn.parameters.findIndex(
        (p) => a.checker.getSymbolAtLocation(p.name) === sym
      )
      if (i >= 0) return values[i]
    }
    return constant(expr)
  }
  for (const stmt of fn.body.statements) {
    if (ts.isThrowStatement(stmt)) return true
    if (
      ts.isReturnStatement(stmt) &&
      stmt.expression &&
      ts.isCallExpression(stmt.expression)
    ) {
      const next = a.child(stmt.expression)
      return next
        ? rejects(a, next, stmt.expression.arguments.map(value), seen)
        : false
    }
    if (!ts.isIfStatement(stmt) || !ts.isBinaryExpression(stmt.expression))
      return false
    const cond = stmt.expression
    const left = value(cond.left),
      right = value(cond.right)
    if (left === undefined || right === undefined) return false
    if (
      cond.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
      cond.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken
    )
      return false
    const match =
      cond.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
        ? left === right
        : left !== right
    if (match) return throws(stmt.thenStatement)
    if (stmt.elseStatement) return throws(stmt.elseStatement)
  }
  return false
}

export function contractRules(a: Analysis) {
  for (const calls of a.calls.values())
    for (const call of calls) {
      const fn = a.child(call)
      if (fn && rejects(a, fn, call.arguments.map(constant), new Set()))
        a.report(
          'flow/always-throws',
          'error',
          call,
          'This call always throws for the supplied arguments.'
        )
    }
}
