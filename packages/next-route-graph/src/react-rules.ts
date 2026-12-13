import path from 'node:path'
import ts from 'typescript'
import type { Analysis } from './analysis'
import { imported, jsxAttribute, jsxValue, constant, owned } from './analysis'
import type { Definition } from './project'

function propReads(a: Analysis, fn: Definition): Set<string> | undefined {
  const param = fn.parameters[0]
  if (!param) return new Set()
  const reads = new Set<string>()
  let unknown = false
  if (ts.isObjectBindingPattern(param.name)) {
    for (const e of param.name.elements) {
      if (e.dotDotDotToken || !ts.isIdentifier(e.name)) return
      const sym = a.checker.getSymbolAtLocation(e.name)
      let used = false
      owned(fn.body, (n) => {
        if (ts.isIdentifier(n) && a.checker.getSymbolAtLocation(n) === sym)
          used = true
      })
      if (used) reads.add((e.propertyName ?? e.name).getText())
    }
    return reads
  }
  if (!ts.isIdentifier(param.name)) return
  const symbol = a.checker.getSymbolAtLocation(param.name)
  owned(fn.body, (n) => {
    if (!ts.isIdentifier(n) || a.checker.getSymbolAtLocation(n) !== symbol)
      return
    if (ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n)
      reads.add(n.parent.name.text)
    else if (
      ts.isElementAccessExpression(n.parent) &&
      ts.isStringLiteral(n.parent.argumentExpression)
    )
      reads.add(n.parent.argumentExpression.text)
    else unknown = true
  })
  return unknown ? undefined : reads
}

function formRules(a: Analysis, open: ts.JsxOpeningLikeElement) {
  if (open.tagName.getText() !== 'form' || !ts.isJsxElement(open.parent)) return
  const action = jsxValue(jsxAttribute(open, 'action'))
  const actionFn = action && a.project.resolveCall(action)
  if (!actionFn || !a.action(actionFn)) return
  const names = new Set<string>()
  let dynamic = false,
    errorReturn = false
  const checked = new Set<Definition>()
  function inspect(fn: Definition) {
    if (checked.has(fn)) return
    checked.add(fn)
    owned(fn.body, (n) => {
      if (
        ts.isReturnStatement(n) &&
        n.expression &&
        ts.isObjectLiteralExpression(n.expression) &&
        n.expression.properties.some((p) => p.name?.getText() === 'error')
      )
        errorReturn = true
      if (!ts.isCallExpression(n)) return
      if (
        ts.isPropertyAccessExpression(n.expression) &&
        ['get', 'has', 'getAll'].includes(n.expression.name.text)
      ) {
        const key = constant(n.arguments[0])
        if (key === undefined) dynamic = true
        else names.add(key)
      }
      const child = a.child(n)
      if (child) inspect(child)
    })
  }
  inspect(actionFn)
  if (errorReturn)
    a.report(
      'flow/no-discarded-error-return',
      'warn',
      open,
      'The form discards an error returned by its action.'
    )
  if (dynamic) return
  owned(open.parent, (n) => {
    if (!ts.isJsxOpeningElement(n) && !ts.isJsxSelfClosingElement(n)) return
    if (
      !['input', 'select', 'textarea', 'button'].includes(n.tagName.getText())
    )
      return
    const key = constant(jsxValue(jsxAttribute(n, 'name')))
    if (key && !names.has(key))
      a.report(
        'flow/no-dead-form-field',
        'warn',
        n,
        'The form submits ' + key + ' but its action never reads it.'
      )
  })
}

export function reactRules(a: Analysis) {
  for (const fn of a.functions) {
    const tags = a.render.get(fn) ?? []
    for (const tag of tags) {
      formRules(a, tag)
      const target = a.project.resolveCall(tag.tagName)
      if (!target || a.client(fn) || !a.client(target)) continue
      const reads = propReads(a, target)
      if (!reads) continue
      for (const attr of tag.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) continue
        const key = attr.name.getText()
        if (key !== 'key' && key !== 'ref' && !reads.has(key))
          a.report(
            'rsc/no-overserialized-client-props',
            'warn',
            fn,
            'The server serializes unused client prop ' + key + '.'
          )
      }
    }
    if (a.client(fn))
      for (const call of a.calls.get(fn) ?? []) {
        if (
          ![
            'Promise.all',
            'Promise.allSettled',
            'Promise.any',
            'Promise.race',
          ].includes(call.expression.getText())
        )
          continue
        const vals = call.arguments[0]
        if (!vals || !ts.isArrayLiteralExpression(vals)) continue
        const actions = vals.elements.filter((n) => {
          const f = ts.isCallExpression(n) && a.child(n)
          return f && a.action(f)
        })
        if (actions.length > 1)
          a.report(
            'next/no-client-parallel-server-actions',
            'warn',
            call,
            'The client schedules multiple Server Actions together. These dispatch serially.'
          )
      }
    if (
      a.manifest.layouts.includes(a.filePath(fn).slice(1)) &&
      a.project.defaultExport(fn.getSourceFile().fileName) === fn
    ) {
      const dir = path.dirname(a.filePath(fn))
      const slots = new Set(
        a.manifest.entries
          .map((e) => '/' + e.filePath)
          .filter((f) => f.startsWith(dir + '/@'))
          .map((f) => f.slice(dir.length + 2).split('/')[0])
      )
      const reads = propReads(a, fn)
      for (const slot of slots)
        if (reads && !reads.has(slot))
          a.report(
            'next/no-unrendered-parallel-slot',
            'warn',
            fn,
            'The layout does not render its @' + slot + ' slot.'
          )
    }
  }
  contextRules(a)
}

function contextRules(a: Analysis) {
  // A context with a usable default is valid without a provider. Only follow
  // a hook whose missing value is explicitly rejected.
  const required = new Map<Definition, ts.Symbol>()
  for (const fn of a.functions) {
    owned(fn.body, (n) => {
      if (!ts.isIfStatement(n)) return
      const failure = ts.isBlock(n.thenStatement)
        ? n.thenStatement.statements[0]
        : n.thenStatement
      if (!failure || !ts.isThrowStatement(failure)) return
      if (
        !ts.isPrefixUnaryExpression(n.expression) ||
        n.expression.operator !== ts.SyntaxKind.ExclamationToken
      )
        return
      const decl = a.checker.getSymbolAtLocation(
        n.expression.operand
      )?.valueDeclaration
      const c = decl && ts.isVariableDeclaration(decl) && decl.initializer
      if (
        !c ||
        !ts.isCallExpression(c) ||
        imported(a.checker, c.expression)?.name !== 'useContext' ||
        !c.arguments[0]
      )
        return
      const imp = imported(a.checker, c.expression)
      if (
        !imp ||
        !ts.resolveModuleName(
          imp.module,
          n.getSourceFile().fileName,
          a.project.program.getCompilerOptions(),
          ts.sys
        ).resolvedModule
      )
        return
      const sym = a.checker.getSymbolAtLocation(c.arguments[0])
      if (sym) required.set(fn, sym)
    })
  }
  if (!required.size) return
  const localProviders = (fn: Definition) => {
    const contexts = new Set<ts.Symbol>()
    for (const tag of a.render.get(fn) ?? []) {
      const name = tag.tagName
      if (
        ts.isPropertyAccessExpression(name) &&
        name.name.text === 'Provider'
      ) {
        const symbol = a.checker.getSymbolAtLocation(name.expression)
        if (symbol) contexts.add(symbol)
      }
    }
    return contexts
  }
  for (const entry of a.manifest.entries.filter((e) => e.kind === 'page')) {
    const page = a.project.defaultExport(path.join(a.root, entry.filePath))
    if (!page) continue
    const contexts = new Set<ts.Symbol>()
    for (const file of a.manifest.layouts) {
      if (!entry.filePath.startsWith(path.dirname(file) + '/')) continue
      const layout = a.project.defaultExport(path.join(a.root, file))
      if (!layout) continue
      for (const tag of a.render.get(layout) ?? []) {
        const fn = a.project.resolveCall(tag.tagName)
        if (
          fn &&
          ts.isJsxElement(tag.parent) &&
          tag.parent.children.some((child) =>
            child.getText().includes('children')
          )
        )
          for (const sym of localProviders(fn)) contexts.add(sym)
      }
      for (const sym of localProviders(layout)) contexts.add(sym)
    }
    const inspect = (
      fn: Definition,
      at: ts.Node,
      available: Set<ts.Symbol>,
      seen: Set<Definition>
    ) => {
      if (seen.has(fn)) return
      const visited = new Set(seen).add(fn)
      for (const [hook, symbol] of required) {
        if (!available.has(symbol) && a.reaches(fn, (c) => a.child(c) === hook))
          a.report(
            'react/no-missing-context-provider',
            'error',
            at,
            'This route renders a component whose context hook throws without a provider.'
          )
      }
      for (const tag of a.render.get(fn) ?? []) {
        const target = a.project.resolveCall(tag.tagName)
        if (!target) continue
        const nested = new Set(available)
        for (
          let p: ts.Node | undefined = tag.parent;
          p && p !== fn;
          p = p.parent
        ) {
          if (!ts.isJsxElement(p) || p.openingElement === tag) continue
          const expr = p.openingElement.tagName
          if (
            ts.isPropertyAccessExpression(expr) &&
            expr.name.text === 'Provider'
          ) {
            const s = a.checker.getSymbolAtLocation(expr.expression)
            if (s) nested.add(s)
          }
          const wrapper = a.project.resolveCall(expr)
          if (wrapper) for (const s of localProviders(wrapper)) nested.add(s)
        }
        inspect(target, tag, nested, visited)
      }
    }
    inspect(page, page, contexts, new Set())
  }
}
