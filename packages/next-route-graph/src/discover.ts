import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { projectPath, type RouteManifest } from './index'

// Inspect literal options without executing the application's configuration.
function configValue(root: string, key: string) {
  for (const ext of ['ts', 'js', 'mjs', 'mts', 'cjs']) {
    const file = path.join(root, 'next.config.' + ext)
    if (!fs.existsSync(file)) continue
    const source = ts.createSourceFile(
      file,
      fs.readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    const declarations = new Map<string, ts.Expression>()
    const unwrap = (value?: ts.Expression): ts.Expression | undefined => {
      const seen = new Set<ts.Expression>()
      while (value && !seen.has(value)) {
        seen.add(value)
        if (ts.isIdentifier(value)) value = declarations.get(value.text)
        else if (
          ts.isAsExpression(value) ||
          ts.isSatisfiesExpression(value) ||
          ts.isParenthesizedExpression(value)
        )
          value = value.expression
        else return value
      }
    }
    for (const stmt of source.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.initializer)
            declarations.set(d.name.text, d.initializer)
        }
      }
    }
    for (const stmt of source.statements) {
      let value
      if (ts.isExportAssignment(stmt)) value = unwrap(stmt.expression)
      if (
        ts.isExpressionStatement(stmt) &&
        ts.isBinaryExpression(stmt.expression) &&
        stmt.expression.left.getText() === 'module.exports'
      )
        value = unwrap(stmt.expression.right)
      if (value && ts.isObjectLiteralExpression(value)) {
        for (const part of key.split('.')) {
          if (!value || !ts.isObjectLiteralExpression(value)) return
          const member: ts.ObjectLiteralElementLike | undefined =
            value.properties.find(
              (p) => p.name?.getText().replace(/^['"]|['"]$/g, '') === part
            )
          value =
            member && ts.isPropertyAssignment(member)
              ? unwrap(member.initializer)
              : undefined
        }
        return value
      }
    }
    return
  }
}

export function cacheComponents(root: string) {
  return [
    configValue(root, 'cacheComponents'),
    configValue(root, 'experimental.dynamicIO'),
    configValue(root, 'experimental.ppr'),
  ].some(
    (v) =>
      v?.kind === ts.SyntaxKind.TrueKeyword ||
      (v && ts.isStringLiteral(v) && v.text === 'incremental')
  )
}

export function discover(root: string): RouteManifest {
  const extensions = configValue(root, 'pageExtensions')
  const pageExtensions =
    extensions && ts.isArrayLiteralExpression(extensions)
      ? extensions.elements.filter(ts.isStringLiteral).map((e) => e.text)
      : ['tsx', 'ts', 'jsx', 'js']
  const manifest: RouteManifest = {
    entries: [],
    layouts: [],
    pageExtensions,
    tsconfigPath: 'tsconfig.json',
    distDir: path.join(root, '.next'),
  }
  const configPath = configValue(root, 'typescript.tsconfigPath')
  if (configPath && ts.isStringLiteral(configPath))
    manifest.tsconfigPath = configPath.text
  const dist = configValue(root, 'distDir')
  if (dist && ts.isStringLiteral(dist))
    manifest.distDir = path.resolve(root, dist.text)
  for (const router of ['app', 'pages']) {
    const dir = [router, 'src/' + router]
      .map((s) => path.join(root, s))
      .find((s) => fs.existsSync(s))
    if (!dir) continue
    if (router === 'app') manifest.appDir = projectPath(root, dir)
    const files = ts.sys.readDirectory(
      dir,
      pageExtensions.map((e) => '.' + e),
      ['**/node_modules/**'],
      ['**/*']
    )
    for (const file of files) {
      const name = projectPath(dir, file)
      const ext = pageExtensions.find((e) => name.endsWith('.' + e))!
      const parts = name.slice(0, -ext.length - 1).split('/')
      const leaf = parts.pop()!
      let handler = false
      if (router === 'app') {
        if (parts.some((s) => s.startsWith('_'))) continue
        if (leaf === 'layout') manifest.layouts.push(projectPath(root, file))
        if (leaf !== 'page' && leaf !== 'route') continue
        handler = leaf === 'route'
      } else {
        if (['_document', '_app', '_error'].includes(leaf)) continue
        if (leaf !== 'index') parts.push(leaf)
        handler = parts[0] === 'api'
      }
      const route =
        '/' +
        parts
          .filter((s) => !s.startsWith('@') && !/^\(.+\)$/.test(s))
          .map((s) => s.replace(/^%5f/i, '_'))
          .join('/')
      manifest.entries.push({
        route,
        filePath: projectPath(root, file),
        kind: handler ? 'handler' : 'page',
      })
    }
  }
  return manifest
}

// Prefer static segments, then dynamic segments, then catch-alls.
export function matchingRoutes(manifest: RouteManifest, target: string) {
  const segments = target.split(/[?#]/)[0].split('/').filter(Boolean)
  const matches = manifest.entries.flatMap((entry) => {
    const pattern = entry.route.split('/').filter(Boolean)
    const rank: number[] = []
    let i = 0
    for (const part of pattern) {
      if (/^\[\[\.\.\..+\]\]$/.test(part)) {
        rank.push(1)
        i = segments.length
        continue
      }
      if (i >= segments.length) return []
      if (/^\[\.\.\..+\]$/.test(part)) {
        rank.push(2)
        i = segments.length
        continue
      }
      if (/^\[[^\]]+\]$/.test(part)) rank.push(3)
      else if (part === segments[i]) rank.push(4)
      else return []
      i++
    }
    return i === segments.length ? [{ entry, rank: rank.join('') + '5' }] : []
  })
  matches.sort((a, b) => b.rank.localeCompare(a.rank))
  return matches.filter((m) => m.rank === matches[0].rank).map((m) => m.entry)
}
