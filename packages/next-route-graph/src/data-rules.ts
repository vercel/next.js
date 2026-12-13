import ts from 'typescript'
import type { Analysis } from './analysis'
import {
  ancestor,
  constant,
  directives,
  isFetch,
  nextApi,
  walk,
} from './analysis'
import { matchingRoutes } from './discover'
import { definitionName, type Definition } from './project'

function requestValue(
  a: Analysis,
  node: ts.Node | undefined,
  seen = new Set<ts.Node>()
): boolean {
  if (!node || seen.has(node)) return false
  seen.add(node)
  if (ts.isCallExpression(node) && a.hasEffect(node, (c) => a.request(c)))
    return true
  if (ts.isIdentifier(node)) {
    const decl = a.checker.getSymbolAtLocation(node)?.valueDeclaration
    if (decl && ts.isVariableDeclaration(decl))
      return requestValue(a, decl.initializer, seen)
  }
  return (
    ts.forEachChild(node, (n) => requestValue(a, n, seen) || undefined) ?? false
  )
}

function inNonRethrowingTry(call: ts.Node, fn: Definition) {
  for (let n = call.parent; n && n !== fn; n = n.parent) {
    if (
      ts.isTryStatement(n) &&
      n.catchClause &&
      call.pos >= n.tryBlock.pos &&
      call.end <= n.tryBlock.end
    ) {
      const body = n.catchClause.block
      const rethrows = body.statements.some(
        (s) =>
          ts.isThrowStatement(s) ||
          (ts.isExpressionStatement(s) &&
            ts.isCallExpression(s.expression) &&
            s.expression.expression.getText().endsWith('unstable_rethrow'))
      )
      if (!rethrows) return true
    }
  }
  return false
}

function hasTag(a: Analysis, c: ts.CallExpression, name: string) {
  return (
    nextApi(a.checker, c) === 'cacheTag' &&
    c.arguments.some((arg) => constant(arg) === name)
  )
}

export function dataRules(a: Analysis) {
  const tags = new Set<string>()
  let openTags = false
  function collectTags(n: ts.Node) {
    if (!ts.isPropertyAssignment(n) || n.name.getText() !== 'tags') return
    if (!ts.isArrayLiteralExpression(n.initializer)) {
      openTags = true
      return
    }
    for (const element of n.initializer.elements) {
      const tag = constant(element)
      if (tag === undefined) openTags = true
      else tags.add(tag)
    }
  }
  for (const cs of a.calls.values())
    for (const c of cs) {
      if (nextApi(a.checker, c) === 'cacheTag')
        for (const arg of c.arguments) {
          const tag = constant(arg)
          if (tag !== undefined) tags.add(tag)
          else openTags = true
        }
      if (isFetch(a.checker, c) && c.arguments[1])
        walk(c.arguments[1], collectTags)
    }
  for (const fn of a.functions) {
    const scoped = directives(fn)
    const cached =
      scoped.has('use cache') || directives(fn.getSourceFile()).has('use cache')
    const client = a.client(fn)
    const route = a.route(fn)
    const render =
      !client &&
      a.project.defaultExport(fn.getSourceFile().fileName) === fn &&
      (route?.kind === 'page' ||
        a.manifest.layouts.includes(a.filePath(fn).slice(1)))
    const handler = route?.kind === 'handler' && a.exported(fn)
    const recentlyStale = new Set<string>()
    for (const c of a.calls.get(fn) ?? []) {
      const api = nextApi(a.checker, c)
      const target = a.child(c)
      if (cached && a.hasEffect(c, (read) => a.request(read)))
        a.report(
          'next/no-dynamic-in-cache',
          'error',
          c,
          'A cached function reaches a request-scoped API through ' +
            c.expression.getText() +
            '.'
        )
      if (
        target &&
        (directives(target).has('use cache') ||
          directives(target.getSourceFile()).has('use cache')) &&
        c.arguments.some((arg, i) => {
          const param = target.parameters[i]
          if (!param || !requestValue(a, arg)) return false
          const sym = a.checker.getSymbolAtLocation(param.name)
          let used = false
          walk(target.body, (n) => {
            if (ts.isIdentifier(n) && a.checker.getSymbolAtLocation(n) === sym)
              used = true
          })
          return used
        })
      )
        a.report(
          'next/no-viewer-in-shared-cache',
          'warn',
          c,
          'A request-scoped argument becomes part of this shared cache key.'
        )
      if (
        handler &&
        a.hasEffect(c, (q) => nextApi(a.checker, q) === 'updateTag')
      )
        a.report(
          'next/no-update-tag-outside-action',
          'error',
          c,
          'A route handler reaches updateTag(), which needs a Server Action.'
        )
      if (
        handler &&
        ['GET', 'HEAD'].includes(definitionName(fn)) &&
        a.hasEffect(c, (q) => a.writes(q))
      )
        a.report(
          'next/no-mutation-in-get-handler',
          'warn',
          c,
          'This GET handler reaches a mutation.'
        )
      if (render && a.hasEffect(c, (q) => a.writes(q)))
        a.report(
          'next/no-mutation-during-render',
          'error',
          c,
          'Rendering this route reaches a mutation.'
        )
      if (api === 'revalidateTag' || api === 'updateTag') {
        const tag = constant(c.arguments[0])
        if (tag !== undefined) {
          if (api === 'revalidateTag') recentlyStale.add(tag)
          if (!openTags && !tags.has(tag))
            a.report(
              'cache/no-dead-tag-invalidation',
              'warn',
              c,
              'No producer in this project declares the invalidated tag ' +
                tag +
                '.'
            )
        }
      }
      if (target) {
        for (const tag of recentlyStale)
          if (a.reaches(target, (read) => hasTag(a, read, tag)))
            a.report(
              'next/no-stale-result-after-revalidate-tag',
              'error',
              c,
              'This read uses tag ' +
                tag +
                ' after revalidation in the same function.'
            )
      }
      if (
        inNonRethrowingTry(c, fn) &&
        a.hasEffect(c, (q) =>
          ['redirect', 'permanentRedirect', 'notFound'].includes(
            nextApi(a.checker, q) ?? ''
          )
        )
      )
        a.report(
          'next/no-swallowed-router-control',
          'error',
          c,
          'The catch block can consume the router control signal.'
        )
      const url =
        isFetch(a.checker, c) ||
        api === 'redirect' ||
        api === 'permanentRedirect'
          ? constant(c.arguments[0])
          : undefined
      if (
        url?.startsWith('/') &&
        !url.startsWith('//') &&
        matchingRoutes(a.manifest, url).length === 0
      )
        a.report(
          'next/no-dead-internal-request',
          'error',
          c,
          'No application route serves ' + url + '.'
        )
      if (
        cached &&
        !scoped.has('use cache: private') &&
        (c.expression.getText() === 'Date.now' ||
          c.expression.getText() === 'Math.random')
      )
        a.report(
          'next/no-current-time-in-cache',
          'warn',
          c,
          'This cached function samples a changing value.'
        )
      const callback = ancestor(fn.parent, ts.isCallExpression)
      if (
        callback &&
        ts.isPropertyAccessExpression(callback.expression) &&
        callback.expression.name.text === 'forEach' &&
        callback.arguments.some((arg) => arg === fn) &&
        a.hasEffect(c, (q) => a.writes(q))
      )
        a.report(
          'flow/no-escaping-unawaited-mutation',
          'warn',
          c,
          'forEach does not await this callback’s mutation.'
        )
      if (
        !client &&
        !a.action(fn) &&
        !handler &&
        api === 'updateTag' &&
        !a.functions.some((f) => a.action(f) && a.reaches(f, (x) => x === c))
      )
        a.report(
          'next/no-update-tag-outside-action',
          'error',
          c,
          'updateTag requires a Server Action.'
        )
      if (
        client &&
        ['redirect', 'notFound'].includes(api ?? '') &&
        ts.isIdentifier(fn.name ?? fn) &&
        /^handle[A-Z]/.test(definitionName(fn))
      )
        a.report(
          'next/no-router-control-in-unsupported-context',
          'error',
          c,
          'This event handler should navigate with the router.'
        )
      if (
        !client &&
        ts.isBinaryExpression(c.parent) &&
        c.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(c.parent.left) &&
        a.hasEffect(c, (q) => a.request(q))
      ) {
        const decl = a.checker.getSymbolAtLocation(
          c.parent.left
        )?.valueDeclaration
        if (decl && !ancestor(decl, ts.isFunctionLike))
          a.report(
            'flow/no-request-value-in-module-state',
            'warn',
            c,
            'A module variable retains a request-scoped value.'
          )
      }
    }
  }
}
