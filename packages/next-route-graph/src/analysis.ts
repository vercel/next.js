import path from 'node:path'
import ts from 'typescript'
import {
  SourceProject,
  definitionName,
  functionBody,
  type Definition,
} from './project'
import { projectPath, type RouteManifest } from './index'

export function walk(node: ts.Node, visit: (node: ts.Node) => void) {
  visit(node)
  ts.forEachChild(node, (n) => walk(n, visit))
}

export function owned(node: ts.Node, visit: (node: ts.Node) => void) {
  if (ts.isFunctionLike(node) || ts.isTypeNode(node)) return
  visit(node)
  ts.forEachChild(node, (n) => owned(n, visit))
}

export function ancestor<T extends ts.Node>(
  n: ts.Node | undefined,
  is: (n: ts.Node) => n is T
): T | undefined {
  for (; n; n = n.parent) if (is(n)) return n
}

export function directives(n: ts.SourceFile | Definition) {
  const body = ts.isSourceFile(n) ? n : n.body
  const result = new Set<string>()
  if (!ts.isSourceFile(body) && !ts.isBlock(body)) return result
  for (const statement of body.statements) {
    if (
      !ts.isExpressionStatement(statement) ||
      !ts.isStringLiteral(statement.expression)
    )
      break
    result.add(statement.expression.text)
  }
  return result
}

export function constant(expr: ts.Expression | undefined): string | undefined {
  if (expr && ts.isStringLiteralLike(expr)) return expr.text
}

export function imported(checker: ts.TypeChecker, expr: ts.Node) {
  const expression = ts.isPropertyAccessExpression(expr)
    ? expr.expression
    : expr
  const declarations =
    checker.getSymbolAtLocation(expression)?.declarations ?? []
  for (const d of declarations) {
    const decl = ancestor(d, ts.isImportDeclaration)
    if (!decl || !ts.isStringLiteral(decl.moduleSpecifier)) continue
    if (ts.isImportSpecifier(d))
      return {
        module: decl.moduleSpecifier.text,
        name: (d.propertyName ?? d.name).text,
      }
    if (
      ts.isPropertyAccessExpression(expr) &&
      (ts.isNamespaceImport(d) || ts.isImportClause(d))
    )
      return { module: decl.moduleSpecifier.text, name: expr.name.text }
  }
}

export function nextApi(checker: ts.TypeChecker, call: ts.CallExpression) {
  const api = imported(checker, call.expression)
  return api?.module.startsWith('next/') || api?.module.startsWith('@next/')
    ? api.name
    : undefined
}

export function globalCall(
  checker: ts.TypeChecker,
  expr: ts.Expression,
  name: string
) {
  if (!ts.isIdentifier(expr) || expr.text !== name) return false
  const declarations = checker.getSymbolAtLocation(expr)?.declarations
  return (
    !declarations ||
    declarations.every((d) => d.getSourceFile().isDeclarationFile)
  )
}

export function isFetch(checker: ts.TypeChecker, call: ts.CallExpression) {
  return globalCall(checker, call.expression, 'fetch')
}

export function fetchMethod(call: ts.CallExpression) {
  const init = call.arguments[1]
  if (!init) return 'GET'
  if (!ts.isObjectLiteralExpression(init)) return
  const field = init.properties.find(
    (p) => p.name?.getText().replace(/['"]/g, '') === 'method'
  )
  if (!field) return 'GET'
  return ts.isPropertyAssignment(field)
    ? constant(field.initializer)?.toUpperCase()
    : undefined
}

export function jsxAttribute(open: ts.JsxOpeningLikeElement, name: string) {
  return open.attributes.properties.find(
    (a): a is ts.JsxAttribute =>
      ts.isJsxAttribute(a) && a.name.getText() === name
  )
}

export function jsxValue(attr: ts.JsxAttribute | undefined) {
  const value = attr?.initializer
  if (!value) return
  if (ts.isJsxExpression(value)) return value.expression
  if (ts.isStringLiteral(value)) return value
}

export interface Diagnostic {
  ruleId: string
  severity: 'error' | 'warn'
  location: { file: string; line: number; column: number }
  message: string
}

export interface GuardFamily {
  entries?: { roles?: string[]; scopes?: string[]; exclude?: string[] }
  guards?: string[]
  sinks?: string[]
}

export type Setting =
  | 'off'
  | 'error'
  | 'warn'
  | {
      severity?: 'off' | 'error' | 'warn'
      families?: Record<string, GuardFamily>
    }
export type Settings = Record<string, Setting>

export class Analysis {
  readonly project: SourceProject
  readonly checker: ts.TypeChecker
  readonly functions: Definition[] = []
  readonly files: ts.SourceFile[]
  readonly calls = new Map<Definition, ts.CallExpression[]>()
  readonly render = new Map<Definition, ts.JsxOpeningLikeElement[]>()
  readonly diagnostics: Diagnostic[] = []
  private seen = new Set<string>()
  constructor(
    readonly root: string,
    readonly manifest: RouteManifest,
    readonly settings: Settings
  ) {
    this.project = new SourceProject(root, manifest)
    this.checker = this.project.checker
    this.files = Array.from(this.project.sources)
    for (const file of this.files) {
      walk(file, (node) => {
        if (!ts.isFunctionLike(node)) return
        const fn = functionBody(node)
        if (!fn) return
        this.functions.push(fn)
        const calls: ts.CallExpression[] = []
        const tags: ts.JsxOpeningLikeElement[] = []
        owned(fn.body, (n) => {
          if (ts.isCallExpression(n)) calls.push(n)
          if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n))
            tags.push(n)
        })
        this.calls.set(fn, calls)
        this.render.set(fn, tags)
      })
    }
  }
  filePath(n: ts.Node) {
    return '/' + projectPath(this.root, n.getSourceFile().fileName)
  }
  selector(fn: Definition) {
    return this.filePath(fn) + '#' + definitionName(fn)
  }
  client(fn: Definition) {
    return directives(fn.getSourceFile()).has('use client')
  }
  action(fn: Definition) {
    return (
      directives(fn).has('use server') ||
      (directives(fn.getSourceFile()).has('use server') && this.exported(fn))
    )
  }
  exported(fn: Definition) {
    const module = this.checker.getSymbolAtLocation(fn.getSourceFile())
    return (
      module &&
      this.checker
        .getExportsOfModule(module)
        .some((s) => s.declarations?.some((d) => functionBody(d) === fn))
    )
  }
  route(fn: Definition) {
    return this.manifest.entries.find(
      (e) => path.resolve(this.root, e.filePath) === fn.getSourceFile().fileName
    )
  }
  child(call: ts.CallExpression) {
    return this.project.resolveCall(call.expression)
  }
  reaches(
    fn: Definition | undefined,
    predicate: (c: ts.CallExpression) => boolean,
    seen = new Set<Definition>()
  ): boolean {
    if (!fn || seen.has(fn)) return false
    seen.add(fn)
    return (this.calls.get(fn) ?? []).some(
      (c) => predicate(c) || this.reaches(this.child(c), predicate, seen)
    )
  }
  hasEffect(
    call: ts.CallExpression,
    predicate: (c: ts.CallExpression) => boolean
  ) {
    return predicate(call) || this.reaches(this.child(call), predicate)
  }
  request(call: ts.CallExpression) {
    const api = imported(this.checker, call.expression)
    return (
      (api?.module === 'next/headers' &&
        ['cookies', 'headers', 'draftMode'].includes(api.name)) ||
      (api?.module === 'next/server' && api.name === 'connection')
    )
  }
  writes(call: ts.CallExpression) {
    if (isFetch(this.checker, call))
      return ['PUT', 'PATCH', 'DELETE', 'POST'].includes(
        fetchMethod(call) ?? ''
      )
    return ['updateTag', 'revalidateTag', 'revalidatePath'].includes(
      nextApi(this.checker, call) ?? ''
    )
  }
  report(
    ruleId: string,
    severity: Diagnostic['severity'],
    node: ts.Node,
    message: string,
    subject = message
  ) {
    const row = this.project.row(node, '', '')
    this.finding(
      ruleId,
      severity,
      { file: '/' + row.file, line: row.line!, column: row.column! },
      message,
      subject
    )
  }
  finding(
    ruleId: string,
    severity: Diagnostic['severity'],
    location: Diagnostic['location'],
    message: string,
    subject = message
  ) {
    const setting = this.settings[ruleId]
    const level =
      typeof setting === 'string' ? setting : (setting?.severity ?? severity)
    if (level === 'off') return
    const key = JSON.stringify([ruleId, location, subject])
    if (this.seen.has(key)) return
    this.seen.add(key)
    this.diagnostics.push({ ruleId, severity: level, location, message })
  }
}
