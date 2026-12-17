import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import ts from 'typescript'
import { projectPath, type GraphRow, type RouteManifest } from './index'

export type Definition = ts.FunctionLikeDeclaration & { body: ts.ConciseBody }

export function functionBody(node?: ts.Node): Definition | undefined {
  if (!node) return
  if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) {
    return functionBody(node.initializer)
  }
  if (ts.isExportAssignment(node)) return functionBody(node.expression)
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return functionBody(node.expression)
  }
  if (ts.isFunctionLike(node) && 'body' in node && node.body) {
    return node as Definition
  }
}

export function definitionName(fn: Definition): string {
  if (fn.name) return fn.name.getText()
  if (
    ts.isVariableDeclaration(fn.parent) ||
    ts.isPropertyAssignment(fn.parent)
  ) {
    return fn.parent.name.getText()
  }
  return ts.isExportAssignment(fn.parent) ||
    ts.getModifiers(fn)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
    ? 'default'
    : '(anonymous)'
}

export function invocation(node: ts.Node) {
  if (ts.isCallExpression(node)) return node.expression
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    return node.tagName
  }
}

export class SourceProject {
  readonly program: ts.Program
  readonly checker: ts.TypeChecker
  readonly sources: Set<ts.SourceFile>

  constructor(
    readonly root: string,
    manifest: RouteManifest,
    entryFiles?: string[]
  ) {
    let config = resolve(root, manifest.tsconfigPath)
    if (!existsSync(config) && manifest.tsconfigPath === 'tsconfig.json') {
      config = join(root, 'jsconfig.json')
    }
    let json = {}
    if (existsSync(config)) {
      const result = ts.readConfigFile(config, ts.sys.readFile)
      if (result.error) {
        throw new Error(
          ts.flattenDiagnosticMessageText(result.error.messageText, '\n')
        )
      }
      json = result.config
    }
    const configHost = entryFiles
      ? { ...ts.sys, readDirectory: () => [] }
      : ts.sys
    const parsed = ts.parseJsonConfigFileContent(
      json,
      configHost,
      dirname(config),
      {
        allowJs: true,
        noEmit: true,
        jsx: ts.JsxEmit.Preserve,
      },
      config
    )
    const error = parsed.errors.find(
      (d) => d.code !== 18003 && d.code !== 18002
    )
    if (error) {
      throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'))
    }

    const output = projectPath(root, manifest.distDir) + '/'
    const local = (file: string) => {
      const path = projectPath(root, file)
      return (
        path !== '..' &&
        !path.startsWith('../') &&
        !isAbsolute(path) &&
        !path.split('/').includes('node_modules') &&
        !path.startsWith(output)
      )
    }
    this.program = ts.createProgram(
      entryFiles ?? parsed.fileNames.filter(local),
      {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        ...parsed.options,
        types: parsed.options.types ?? [],
      }
    )
    this.checker = this.program.getTypeChecker()
    this.sources = new Set(
      this.program
        .getSourceFiles()
        .filter((file) => !file.isDeclarationFile && local(file.fileName))
    )
  }

  row(node: ts.Node, kind: string, detail: string): GraphRow {
    const src = node.getSourceFile()
    const { line, character } = src.getLineAndCharacterOfPosition(
      node.getStart(src)
    )
    return {
      kind,
      detail,
      file: projectPath(this.root, src.fileName),
      line: line + 1,
      column: character + 1,
    }
  }

  private definition(symbol?: ts.Symbol) {
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
      symbol = this.checker.getAliasedSymbol(symbol)
    }
    for (const declaration of symbol?.declarations ?? []) {
      const fn = functionBody(declaration)
      if (fn && this.sources.has(fn.getSourceFile())) return fn
    }
  }

  resolveCall(expr: ts.Node) {
    return this.definition(this.checker.getSymbolAtLocation(expr))
  }

  defaultExport(file: string) {
    const source = this.program.getSourceFile(file)
    const module = source && this.checker.getSymbolAtLocation(source)
    if (module) {
      return this.definition(
        this.checker
          .getExportsOfModule(module)
          .find((s) => s.name === 'default')
      )
    }
  }

  related(query: 'callers' | 'peers', selector: string): GraphRow[] {
    selector = selector.replace(/^\//, '')
    const hash = selector.lastIndexOf('#')
    const file = this.program.getSourceFile(
      resolve(this.root, selector.slice(0, hash))
    )
    if (!file || !this.sources.has(file)) {
      throw new Error('No project function found for ' + selector)
    }
    const name = selector.slice(hash + 1)
    const candidates = new Set<Definition>()
    const edges = new Map<Definition, Set<Definition>>()
    const sites = new Map<Definition, GraphRow[]>()
    for (const source of this.sources) {
      const visit = (node: ts.Node, owner?: Definition) => {
        if (ts.isFunctionLike(node)) {
          owner = functionBody(node)
          if (owner && source === file && definitionName(owner) === name) {
            candidates.add(owner)
          }
        }
        const expr = invocation(node)
        const target = expr && this.resolveCall(expr)
        if (target && expr) {
          const callers = sites.get(target) ?? []
          callers.push(
            this.row(
              expr,
              ts.isCallExpression(node) ? 'call' : 'render',
              owner ? definitionName(owner) : '(module)'
            )
          )
          sites.set(target, callers)
          if (owner) {
            const targets = edges.get(owner) ?? new Set()
            targets.add(target)
            edges.set(owner, targets)
          }
        }
        ts.forEachChild(node, (child) => visit(child, owner))
      }
      visit(source)
    }
    const module = this.checker.getSymbolAtLocation(file)
    const exported =
      module &&
      this.definition(
        this.checker.getExportsOfModule(module).find((s) => s.name === name)
      )
    if (exported) candidates.add(exported)
    if (!candidates.size) {
      throw new Error('No project function found for ' + selector)
    }
    if (candidates.size > 1) {
      throw new Error('Ambiguous function name in ' + selector)
    }
    const [subject] = candidates
    const order = (a: GraphRow, b: GraphRow) =>
      a.file.localeCompare(b.file) || a.line! - b.line! || a.column! - b.column!
    if (query === 'callers') return (sites.get(subject) ?? []).sort(order)
    const related = []
    for (const [peer, targets] of edges) {
      if (peer === subject) continue
      const shared = [...targets].filter((fn) => edges.get(subject)?.has(fn))
      if (shared.length) {
        const names = shared.map(definitionName).sort().join(', ')
        related.push({
          count: shared.length,
          row: this.row(
            peer,
            'peer',
            definitionName(peer) + ' (shares ' + names + ')'
          ),
        })
      }
    }
    return related
      .sort((a, b) => b.count - a.count || order(a.row, b.row))
      .map((result) => result.row)
  }
}
