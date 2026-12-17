import { existsSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { type RouteManifest, type GraphRow, projectPath } from './index'
import { SourceProject, definitionName, type Definition } from './project'

type Render = (depth: number) => void
type Props = Map<string, Render[]>

function importedFrom(node: ts.Node) {
  while (!ts.isImportDeclaration(node)) {
    if (!node.parent) return
    node = node.parent
  }
  if (ts.isStringLiteral(node.moduleSpecifier)) return node.moduleSpecifier.text
}

function isSuspense(tag: ts.JsxTagNameExpression, checker: ts.TypeChecker) {
  if (ts.isPropertyAccessExpression(tag)) {
    if (tag.name.text !== 'Suspense') return false
    const imports = checker.getSymbolAtLocation(tag.expression)?.declarations
    return imports?.some(
      (d) =>
        (ts.isImportClause(d) || ts.isNamespaceImport(d)) &&
        importedFrom(d) === 'react'
    )
  }
  return checker
    .getSymbolAtLocation(tag)
    ?.declarations?.some(
      (d) =>
        ts.isImportSpecifier(d) &&
        (d.propertyName ?? d.name).text === 'Suspense' &&
        importedFrom(d) === 'react'
    )
}

// Visit source-level call/render edges. Keep evaluation of a JSX expression
// separate from rendering its elements: await in a prop runs in the caller.
class Trace {
  readonly rows: GraphRow[] = []
  private active = new Set<Definition>()
  private guarded = false
  private currentSegment?: string
  private visits = 0
  private truncated = false
  constructor(private project: SourceProject) {}

  private enter(row: GraphRow, depth: number) {
    if (this.truncated) return false
    if (++this.visits > 2000 || depth > 64) {
      this.rows.push({
        ...row,
        kind: 'unresolved',
        detail: 'Trace limit reached',
        depth,
      })
      this.truncated = true
      return false
    }
    this.rows.push({
      ...row,
      depth,
      segment: this.currentSegment,
      guarded: this.guarded,
    })
    return true
  }

  segment(file: string, label: string, depth: number, props: Props) {
    const fn = this.project.defaultExport(file)
    if (fn) {
      const parentSegment = this.currentSegment
      const parentBoundary = this.guarded
      this.currentSegment = projectPath(this.project.root, file)
      this.guarded = false
      this.follow(fn, label, depth, props)
      this.currentSegment = parentSegment
      this.guarded = parentBoundary
    } else {
      this.enter(
        {
          file: projectPath(this.project.root, file),
          kind: 'unresolved',
          detail: label + ' default export',
        },
        depth
      )
    }
  }

  loading(file: string, depth: number) {
    this.enter(
      {
        file: projectPath(this.project.root, file),
        kind: 'boundary',
        detail: 'loading (segment fallback)',
      },
      depth
    )
  }

  private follow(fn: Definition, kind: string, depth: number, props: Props) {
    for (const child of this.evaluate(fn, kind, depth, props)) child(depth + 1)
  }

  private evaluate(
    fn: Definition,
    kind: string,
    depth: number,
    props: Props
  ): Render[] {
    if (this.active.has(fn)) {
      this.enter(
        this.project.row(
          fn,
          'unresolved',
          'Recursive call to ' + definitionName(fn)
        ),
        depth
      )
      return []
    }
    if (!this.enter(this.project.row(fn, kind, definitionName(fn)), depth)) {
      return []
    }
    this.active.add(fn)
    const elements = this.inspect(fn, props, depth + 1)
    this.active.delete(fn)
    return elements
  }

  private inspect(fn: Definition, props: Props, depth: number) {
    const checker = this.project.checker
    const param = fn.parameters[0]?.name
    const bindings = new Map<ts.Symbol, Render[]>()
    if (param && ts.isObjectBindingPattern(param)) {
      for (const element of param.elements) {
        const name = element.propertyName ?? element.name
        const symbol = checker.getSymbolAtLocation(element.name)
        if (symbol && ts.isIdentifier(name)) {
          bindings.set(symbol, props.get(name.text) ?? [])
        }
      }
    }
    const visit = (node: ts.Node): Render[] => {
      if (
        this.truncated ||
        ts.isFunctionLike(node) ||
        ts.isClassLike(node) ||
        ts.isTypeNode(node)
      ) {
        return []
      }
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        ts.isIdentifier(node.name)
      ) {
        const values = visit(node.initializer)
        const symbol = checker.getSymbolAtLocation(node.name)
        if (symbol) bindings.set(symbol, values)
        return []
      }
      if (ts.isExpressionStatement(node)) {
        visit(node.expression)
        return []
      }
      if (ts.isIdentifier(node)) {
        const symbol = checker.getSymbolAtLocation(node)
        if (symbol && bindings.has(symbol)) return bindings.get(symbol)!
      }
      if (
        param &&
        ts.isIdentifier(param) &&
        ts.isPropertyAccessExpression(node) &&
        checker.getSymbolAtLocation(node.expression) ===
          checker.getSymbolAtLocation(param)
      ) {
        return props.get(node.name.text) ?? []
      }
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        return this.element(node, visit)
      }
      if (ts.isAwaitExpression(node)) {
        this.enter(
          this.project.row(node, 'await', node.expression.getText()),
          depth
        )
      }
      if (ts.isCallExpression(node)) {
        return this.call(node, depth, visit)
      }
      const elements: Render[] = []
      ts.forEachChild(node, (child) => {
        elements.push(...visit(child))
      })
      return elements
    }
    return visit(fn.body)
  }
  private element(
    node: ts.JsxElement | ts.JsxSelfClosingElement,
    visit: (node: ts.Node) => Render[]
  ): Render[] {
    const opening = ts.isJsxElement(node) ? node.openingElement : node
    const tag = opening.tagName
    const jsxProps: Props = new Map()
    for (const attr of opening.attributes.properties) {
      if (ts.isJsxAttribute(attr) && attr.initializer) {
        jsxProps.set(attr.name.getText(), visit(attr.initializer))
      } else if (ts.isJsxSpreadAttribute(attr)) visit(attr.expression)
    }
    if (ts.isJsxElement(node) && node.children.length) {
      jsxProps.set('children', node.children.flatMap(visit))
    }
    const children = jsxProps.get('children') ?? []
    if (isSuspense(tag, this.project.checker)) {
      const fallback = opening.attributes.properties.find(
        (a) => ts.isJsxAttribute(a) && a.name.getText() === 'fallback'
      )
      return [
        (level) => {
          if (
            !this.enter(
              this.project.row(
                tag,
                'boundary',
                fallback?.getText() ?? 'Suspense'
              ),
              level
            )
          ) {
            return
          }
          for (const child of jsxProps.get('fallback') ?? []) child(level)
          const outer = this.guarded
          this.guarded = true
          for (const child of children) child(level + 1)
          this.guarded = outer
        },
      ]
    }
    if (ts.isIdentifier(tag) && /^[a-z]/.test(tag.text)) return children
    const decl = this.project.checker.getSymbolAtLocation(tag)?.valueDeclaration
    if (
      decl &&
      ts.isVariableDeclaration(decl) &&
      decl.initializer &&
      ts.isConditionalExpression(decl.initializer)
    ) {
      const alternatives = [
        decl.initializer.whenTrue,
        decl.initializer.whenFalse,
      ]
      if (
        alternatives.some((n) => n.getText() === 'Fragment') &&
        alternatives.some(
          (n) => ts.isIdentifier(n) && isSuspense(n, this.project.checker)
        )
      ) {
        return [
          (level) => {
            this.enter(
              this.project.row(
                tag,
                'unresolved',
                'Conditional Suspense boundary'
              ),
              level
            )
            for (const child of children) child(level + 1)
          },
        ]
      }
    }
    const component = this.project.resolveCall(tag)
    return [
      (level) => {
        if (component) this.follow(component, 'component', level, jsxProps)
        else {
          this.enter(this.project.row(tag, 'unresolved', tag.getText()), level)
        }
      },
    ]
  }

  private call(
    node: ts.CallExpression,
    depth: number,
    visit: (node: ts.Node) => Render[]
  ): Render[] {
    if (
      node.arguments.some(
        (a) => ts.isFunctionExpression(a) || ts.isArrowFunction(a)
      )
    ) {
      this.enter(
        this.project.row(
          node,
          'unresolved',
          'Callback passed to ' + node.expression.getText()
        ),
        depth
      )
    }
    const rendered = node.arguments.flatMap(visit)
    // Also visit calls in a receiver such as getClient().read().
    visit(node.expression)
    const callee = this.project.resolveCall(node.expression)
    if (!callee) {
      const symbol = this.project.checker.getSymbolAtLocation(node.expression)
      const read = symbol?.declarations?.some((d) => {
        if (
          symbol.name === 'fetch' &&
          this.project.program.isSourceFileDefaultLibrary(d.getSourceFile())
        ) {
          return true
        }
        if (!ts.isImportSpecifier(d)) return false
        const name = (d.propertyName ?? d.name).text
        return (
          importedFrom(d) === 'next/headers' &&
          ['cookies', 'headers', 'draftMode'].includes(name)
        )
      })
      this.enter(
        this.project.row(
          node.expression,
          read ? 'read' : 'unresolved',
          node.expression.getText()
        ),
        depth
      )
    }
    // A call can consume JSX arguments without rendering them.
    if (rendered.length) {
      this.enter(
        this.project.row(node, 'unresolved', 'JSX passed to a function'),
        depth
      )
    }
    return callee ? this.evaluate(callee, 'call', depth, new Map()) : []
  }
}

export function traceRoutes(
  root: string,
  manifest: RouteManifest,
  pages: RouteManifest['entries'],
  existingProject?: SourceProject
) {
  const app = manifest.appDir && resolve(root, manifest.appDir)
  const layouts = new Set(manifest.layouts.map((file) => resolve(root, file)))
  const chains = pages.map((page) => {
    const file = resolve(root, page.filePath)
    const segments = []
    if (app && (dirname(file) === app || file.startsWith(app + sep))) {
      for (let dir = dirname(file); ; dir = dirname(dir)) {
        const files = (base: string) =>
          manifest.pageExtensions.map((ext) => join(dir, base + '.' + ext))
        const childSegment = relative(dir, file).split(sep)[0]
        segments.unshift({
          layout: files('layout').find((f) => layouts.has(f)),
          loading: files('loading').find((f) => existsSync(f)),
          slot: childSegment.startsWith('@')
            ? childSegment.slice(1)
            : 'children',
        })
        if (dir === app) break
      }
    }
    return { route: page.route, file, segments }
  })
  const roots = chains.flatMap(({ file, segments }) => [
    file,
    ...segments.flatMap((s) => (s.layout ? [s.layout] : [])),
  ])
  const project =
    existingProject ?? new SourceProject(root, manifest, [...new Set(roots)])
  const traces = new Map<string, Trace>()
  for (const { route, file, segments } of chains) {
    const pageTrace = traces.get(route) ?? new Trace(project)
    traces.set(route, pageTrace)
    const next = (i: number, depth: number) => {
      if (i === segments.length) {
        return pageTrace.segment(file, 'page', depth, new Map())
      }
      const { layout, loading, slot } = segments[i]
      const contents: Render = (level) => {
        if (loading) pageTrace.loading(loading, level)
        next(i + 1, level + (loading ? 1 : 0))
      }
      if (layout) {
        pageTrace.segment(
          layout,
          'layout',
          depth,
          new Map([[slot, [contents]]])
        )
      } else contents(depth)
    }
    next(0, 0)
  }
  return new Map(Array.from(traces, ([route, trace]) => [route, trace.rows]))
}
