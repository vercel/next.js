import ts from 'typescript'
import type { Analysis } from './analysis'
import { directives, imported, nextApi } from './analysis'
import { definitionName, type Definition } from './project'

/** Resolve a schema declaration across imports and aliases. An arbitrary object
 * with an insert() or from() method is insufficient evidence of a table. */
function tableDeclaration(
  a: Analysis,
  expression: ts.Expression,
  seen = new Set<ts.Node>()
): ts.VariableDeclaration | undefined {
  if (seen.has(expression)) return
  seen.add(expression)
  let symbol = a.checker.getSymbolAtLocation(expression)
  if (symbol && symbol.flags & ts.SymbolFlags.Alias)
    symbol = a.checker.getAliasedSymbol(symbol)
  const decl = symbol?.valueDeclaration
  if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return
  const value = decl.initializer
  if (!ts.isCallExpression(value)) return tableDeclaration(a, value, seen)
  const factory = imported(a.checker, value.expression)
  if (
    factory &&
    [
      'drizzle-orm/pg-core#pgTable',
      'drizzle-orm/mysql-core#mysqlTable',
      'drizzle-orm/sqlite-core#sqliteTable',
    ].includes(factory.module + '#' + factory.name)
  )
    return decl
}

function reachableCalls(a: Analysis, entry: Definition) {
  const seen = new Set<Definition>()
  const calls = new Set<ts.CallExpression>()
  function visit(fn: Definition) {
    if (seen.has(fn)) return
    seen.add(fn)
    for (const call of a.calls.get(fn) ?? []) {
      calls.add(call)
      const child = a.child(call)
      if (child) visit(child)
    }
  }
  visit(entry)
  return calls
}

export function tableRules(a: Analysis) {
  const readers = new Map<ts.VariableDeclaration, Definition>()
  const reads = new Set([
    'from',
    'innerJoin',
    'leftJoin',
    'rightJoin',
    'fullJoin',
  ])
  const writes = new Set(['insert', 'update', 'delete'])
  function tableAt(call: ts.CallExpression, methods: Set<string>) {
    if (
      !ts.isPropertyAccessExpression(call.expression) ||
      !methods.has(call.expression.name.text) ||
      !call.arguments[0]
    )
      return
    return tableDeclaration(a, call.arguments[0])
  }

  for (const fn of a.functions) {
    if (
      !directives(fn).has('use cache') &&
      !directives(fn.getSourceFile()).has('use cache')
    )
      continue
    for (const call of reachableCalls(a, fn)) {
      const table = tableAt(call, reads)
      if (table && !readers.has(table)) readers.set(table, fn)
    }
  }
  if (!readers.size) return
  for (const fn of a.functions) {
    const routeHandler =
      a.route(fn)?.kind === 'handler' &&
      a.exported(fn) &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(definitionName(fn))
    if (!a.action(fn) && !routeHandler) continue
    const calls = reachableCalls(a, fn)
    if (
      [...calls].some((c) =>
        ['refresh', 'updateTag', 'revalidateTag', 'revalidatePath'].includes(
          nextApi(a.checker, c) ?? ''
        )
      )
    )
      continue
    const missing = new Map<ts.VariableDeclaration, Definition>()
    let first: ts.CallExpression | undefined
    for (const call of calls) {
      const table = tableAt(call, writes)
      const reader = table && readers.get(table)
      if (!reader || !table) continue
      first ??= call
      missing.set(table, reader)
    }
    if (first) {
      const details = [...missing].map(
        ([table, reader]) =>
          table.name.getText() + ' (read by ' + a.selector(reader) + ')'
      )
      a.report(
        'cache/no-uninvalidated-table-write',
        'warn',
        first,
        'This writer reaches cached tables without invalidation: ' +
          details.join(', ') +
          '.'
      )
    }
  }
}
