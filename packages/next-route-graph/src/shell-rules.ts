import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import type { Analysis } from './analysis'
import { owned, nextApi, ancestor } from './analysis'
import { cacheComponents } from './discover'
import { traceRoutes } from './traps'

function underlyings(
  a: Analysis,
  expression: ts.Expression,
  seen = new Set<ts.Node>()
): Set<string> {
  const out = new Set<string>()
  if (seen.has(expression)) return out
  seen.add(expression)
  if (
    ts.isIdentifier(expression) &&
    ['params', 'searchParams'].includes(expression.text)
  )
    out.add(expression.text)
  if (!ts.isCallExpression(expression)) return out
  const api = nextApi(a.checker, expression)
  if (api) out.add(api)
  const fn = a.child(expression)
  if (fn) {
    for (const call of a.calls.get(fn) ?? [])
      for (const dep of underlyings(a, call, seen)) out.add(dep)
  }
  return out
}

function allowsSink(
  family: string,
  sources: ts.SourceFile[],
  exts: string[],
  segment: string
) {
  if (
    exts.some((e) =>
      fs.existsSync(path.join(path.dirname(segment), 'loading.' + e))
    ) &&
    /[/\\]page\./.test(segment)
  )
    return true
  const settings = sources.flatMap((src) =>
    src.statements
      .filter(ts.isVariableStatement)
      .filter((s) =>
        ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      )
      .flatMap((s) =>
        s.declarationList.declarations
          .filter((d) =>
            [
              'instant',
              'unstable_instant',
              'unstable_disableValidation',
              'prefetch',
            ].includes(d.name.getText())
          )
          .map((d) => d.getText())
      )
  )
  const text = settings.join('\n')
  const instant =
    settings.filter((s) => /^(?:unstable_)?instant\b/.test(s)).at(-1) ?? ''
  const segmentSettings = instant
  if (
    /(?:instant\s*=\s*false|level\s*:\s*['"]disabled|unstable_disable(?:Build|Dev)?Validation\s*:\s*true)/.test(
      segmentSettings
    )
  )
    return true
  const partial = /prefetch\s*[:=]\s*['"]partial/.test(text)
  if (family === 'next:prefetch-stage') return !partial
  if (family === 'next:session-read')
    return partial || /unstable_samples\s*:[\s\S]*?\bcookies\b/.test(text)
  if (family === 'next:url-read')
    return (
      (/unstable_samples\s*:/.test(text) &&
        !/unstable_samples\s*:[\s\S]*?\bcookies\b/.test(text)) ||
      sources.some((s) =>
        s.statements.some(
          (n) =>
            ts.isFunctionDeclaration(n) &&
            n.name?.text === 'generateStaticParams' &&
            n.body &&
            !/return\s*\[\s*\]/.test(n.body.getText())
        )
      )
    )
  return false
}

export function shellRules(a: Analysis) {
  const pages = a.manifest.entries.filter((e) => e.kind === 'page')
  const waits = new Map<
    string,
    { node: ts.AwaitExpression; depends: Set<string> }
  >()
  for (const fn of a.functions) {
    const tags = a.render.get(fn) ?? []
    owned(fn.body, (n) => {
      if (!ts.isAwaitExpression(n)) return
      const depends = underlyings(a, n.expression)
      const binding = ancestor(n.parent, ts.isVariableDeclaration)
      const value =
        binding &&
        binding.initializer &&
        binding.initializer.pos <= n.pos &&
        binding.initializer.end >= n.end
          ? binding.name
          : undefined
      const symbol =
        value && ts.isIdentifier(value)
          ? a.checker.getSymbolAtLocation(value)
          : undefined
      let readers = 0
      let independent = false
      function dependsOnValue(node: ts.Node, seen: Set<ts.Node>): boolean {
        if (!symbol || seen.has(node)) return false
        seen.add(node)
        if (ts.isIdentifier(node)) {
          const ref = a.checker.getSymbolAtLocation(node)
          if (ref === symbol) return true
          if (
            ref?.valueDeclaration &&
            ts.isVariableDeclaration(ref.valueDeclaration) &&
            ref.valueDeclaration.initializer &&
            dependsOnValue(ref.valueDeclaration.initializer, seen)
          )
            return true
        }
        return (
          ts.forEachChild(
            node,
            (child) => dependsOnValue(child, seen) || undefined
          ) ?? false
        )
      }
      for (const tag of tags) {
        if (!ts.isIdentifier(tag.tagName) || tag.tagName.text === 'Suspense')
          continue
        const parent = ts.isJsxOpeningElement(tag) ? tag.parent : tag
        if (
          ts.isJsxElement(parent) &&
          parent.children.some(
            (c) => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c)
          )
        )
          continue
        const reads = dependsOnValue(parent, new Set())
        if (reads) readers++
        else independent = true
      }
      const singleReader = !!symbol && readers === 1
      const bareRequest =
        ts.isExpressionStatement(n.parent) &&
        ts.isCallExpression(n.expression) &&
        a.request(n.expression)
      const free = independent && (singleReader || bareRequest)
      const site = ts.isIdentifier(n.expression) ? n : n.expression
      if (
        free &&
        (depends.has('cookies') ||
          depends.has('headers') ||
          depends.has('connection') ||
          depends.has('draftMode') ||
          depends.has('searchParams'))
      )
        a.report(
          'scope/no-over-suspension',
          'warn',
          site,
          'This await delays rendered content that does not read its result.'
        )
      const key = a.project.row(n, '', '')
      waits.set(key.file + ':' + key.line + ':' + key.column, {
        node: n,
        depends,
      })
      if (
        value &&
        ts.isArrayBindingPattern(value) &&
        ts.isCallExpression(n.expression) &&
        n.expression.expression.getText() === 'Promise.all' &&
        ts.isArrayLiteralExpression(n.expression.arguments[0])
      ) {
        const consumers = new Set<ts.JsxOpeningLikeElement>()
        const split = value.elements.every((el) => {
          if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name))
            return false
          const sym = a.checker.getSymbolAtLocation(el.name)
          const users = tags.filter((tag) => {
            let uses = false
            owned(tag.attributes, (ref) => {
              if (
                ts.isIdentifier(ref) &&
                a.checker.getSymbolAtLocation(ref) === sym
              )
                uses = true
            })
            return uses
          })
          if (users.length !== 1 || consumers.has(users[0])) return false
          consumers.add(users[0])
          return true
        })
        if (split && consumers.size > 1)
          a.report(
            'scope/no-over-suspension',
            'warn',
            n.expression,
            'Promise.all makes independent render slots wait for the slowest read.'
          )
      }
    })
  }
  const cache = cacheComponents(a.root)

  for (const page of pages) {
    const layouts = a.manifest.layouts
      .filter((f) => page.filePath.startsWith(path.posix.dirname(f) + '/'))
      .sort((left, right) => left.length - right.length)
    const sources = [...layouts, page.filePath]
      .map((f) => a.project.program.getSourceFile(path.join(a.root, f)))
      .filter((s): s is ts.SourceFile => !!s)
    // Parallel page segments contribute to the shell selected for this URL.
    const runtimeSlot = pages.some((sibling) => {
      if (
        sibling.route !== page.route ||
        sibling === page ||
        !sibling.filePath.split('/').some((s) => s.startsWith('@'))
      )
        return false
      const source = a.project.program.getSourceFile(
        path.resolve(a.root, sibling.filePath)
      )
      return source?.statements.some(
        (s) =>
          ts.isVariableStatement(s) &&
          ts
            .getModifiers(s)
            ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
          s.declarationList.declarations.some(
            (d) =>
              d.name.getText() === 'prefetch' &&
              d.initializer &&
              ts.isStringLiteral(d.initializer) &&
              d.initializer.text === 'partial'
          )
      )
    })
    const enabled =
      cache ||
      sources.some((s) =>
        /export\s+const\s+(?:unstable_)?instant\b/.test(s.text)
      )
    const rows =
      traceRoutes(a.root, a.manifest, [page], a.project).get(page.route) ?? []
    let delegatedDepth = Infinity
    for (const row of rows) {
      const depth = row.depth ?? 0
      if (
        depth < delegatedDepth ||
        (depth === delegatedDepth && row.kind !== 'call')
      )
        delegatedDepth = Infinity
      if (row.kind !== 'await' || !row.segment || depth > delegatedDepth)
        continue
      const wait = waits.get(row.file + ':' + row.line + ':' + row.column)
      if (!wait) continue
      const dep = wait.depends
      const families = new Set<string>()
      for (const name of dep) {
        if (['cookies', 'headers', 'draftMode'].includes(name))
          families.add('next:session-read')
        if (name === 'connection') families.add('next:dynamic-read')
        if (['prefetch', 'navigation', 'prefetchStage'].includes(name))
          families.add('next:prefetch-stage')
        if (['params', 'searchParams'].includes(name))
          families.add('next:url-read')
      }
      if (!families.size) continue
      delegatedDepth = depth
      const segment = path.resolve(a.root, row.segment)
      const ancestors = sources.filter(
        (src) =>
          src.fileName === segment ||
          layouts.some(
            (file) =>
              path.resolve(a.root, file) === src.fileName &&
              segment.startsWith(path.dirname(src.fileName) + path.sep)
          )
      )
      for (const family of families) {
        if (
          enabled &&
          !(
            runtimeSlot &&
            row.segment === page.filePath &&
            family === 'next:session-read'
          ) &&
          !row.guarded &&
          !allowsSink(family, ancestors, a.manifest.pageExtensions, segment)
        ) {
          a.report(
            'no-unguarded-sink',
            'error',
            ts.isIdentifier(wait.node.expression)
              ? wait.node
              : wait.node.expression,
            family +
              ' is reached before a loading boundary in ' +
              row.segment +
              ' on ' +
              page.route +
              '.',
            family
          )
        }
      }
    }
  }
}
