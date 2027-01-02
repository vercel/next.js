// Build-time `const enum` inliner for `packages/next/taskfile-swc.js`.
//
// SWC compiles single files in isolation, so TypeScript `const enum`s compile
// to runtime IIFE objects and unmangled property accesses (`PrefetchHint.X`).
// Inlining resolved `const enum` member accesses to their literal values before
// SWC runs lets SWC elide the now type-only imports, lets bundlers tree-shake
// the `/*#__PURE__*/` enum IIFEs, and unlocks constant folding on bitmasks.

const fs = require('fs')
const path = require('path')
const ts = require('typescript')

const SRC_ROOT = path.join(__dirname, 'src')

/** @type {Map<string, Map<string, Map<string, number | string>>> | null} */
let enumIndex = null
/** @type {Map<string, Map<string, { target: string, exportedName: string }>> | null} */
let reExportIndex = null
/** @type {Set<string> | null} */
let knownEnumNames = null

function resolveTsFile(baseDir, specifier) {
  if (!specifier.startsWith('.')) return null
  const stripped = specifier.replace(/\.(?:[cm]?js|tsx?)$/, '')
  const base = path.resolve(baseDir, stripped)
  if (!base.startsWith(SRC_ROOT + path.sep) && base !== SRC_ROOT) return null
  const candidates = [
    base + '.ts',
    base + '.tsx',
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return null
}

function evalConstExpr(node, members) {
  if (ts.isParenthesizedExpression(node)) {
    return evalConstExpr(node.expression, members)
  }
  if (ts.isNumericLiteral(node)) {
    return Number(node.text)
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  if (ts.isPrefixUnaryExpression(node)) {
    const v = evalConstExpr(node.operand, members)
    if (typeof v !== 'number') return undefined
    switch (node.operator) {
      case ts.SyntaxKind.MinusToken:
        return -v
      case ts.SyntaxKind.PlusToken:
        return +v
      case ts.SyntaxKind.TildeToken:
        return ~v
      default:
        return undefined
    }
  }
  if (ts.isBinaryExpression(node)) {
    const l = evalConstExpr(node.left, members)
    const r = evalConstExpr(node.right, members)
    if (typeof l !== 'number' || typeof r !== 'number') return undefined
    switch (node.operatorToken.kind) {
      case ts.SyntaxKind.BarToken:
        return l | r
      case ts.SyntaxKind.AmpersandToken:
        return l & r
      case ts.SyntaxKind.CaretToken:
        return l ^ r
      case ts.SyntaxKind.LessThanLessThanToken:
        return l << r
      case ts.SyntaxKind.GreaterThanGreaterThanToken:
        return l >> r
      case ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken:
        return l >>> r
      case ts.SyntaxKind.PlusToken:
        return l + r
      case ts.SyntaxKind.MinusToken:
        return l - r
      case ts.SyntaxKind.AsteriskToken:
        return l * r
      default:
        return undefined
    }
  }
  if (ts.isIdentifier(node)) {
    return members.get(node.text)
  }
  return undefined
}

function extractConstEnumsFromSourceFile(sf) {
  /** @type {Map<string, Map<string, number | string>>} */
  const enums = new Map()
  /** @type {Map<string, { target: string, exportedName: string }>} */
  const reExports = new Map()

  for (const stmt of sf.statements) {
    if (ts.isEnumDeclaration(stmt)) {
      const mods = stmt.modifiers
      const isConst = mods?.some((m) => m.kind === ts.SyntaxKind.ConstKeyword)
      const isDeclare = mods?.some(
        (m) => m.kind === ts.SyntaxKind.DeclareKeyword
      )
      if (!isConst || isDeclare) continue

      const members = new Map()
      let nextNumeric = 0
      let valid = true
      for (const m of stmt.members) {
        let memberName
        if (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) {
          memberName = m.name.text
        } else {
          valid = false
          break
        }
        if (m.initializer) {
          const val = evalConstExpr(m.initializer, members)
          if (val === undefined) {
            valid = false
            break
          }
          members.set(memberName, val)
          nextNumeric = typeof val === 'number' ? val + 1 : undefined
        } else {
          if (typeof nextNumeric !== 'number') {
            valid = false
            break
          }
          members.set(memberName, nextNumeric)
          nextNumeric += 1
        }
      }
      if (valid && members.size > 0) {
        enums.set(stmt.name.text, members)
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      const target = resolveTsFile(
        path.dirname(sf.fileName),
        stmt.moduleSpecifier.text
      )
      if (!target) continue
      for (const spec of stmt.exportClause.elements) {
        if (spec.isTypeOnly) continue
        const exportedName = (spec.propertyName || spec.name).text
        reExports.set(spec.name.text, { target, exportedName })
      }
    }
  }
  return { enums, reExports }
}

function buildIndex() {
  enumIndex = new Map()
  reExportIndex = new Map()
  knownEnumNames = new Set()

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'compiled' || entry.name === 'node_modules') continue
        walk(full)
      } else if (
        (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
        !entry.name.endsWith('.d.ts') &&
        !entry.name.endsWith('.test.ts') &&
        !entry.name.endsWith('.test.tsx')
      ) {
        const text = fs.readFileSync(full, 'utf8')
        const hasConstEnum = text.includes('const enum ')
        const hasReExport =
          text.includes('export {') && text.includes('} from ')
        if (!hasConstEnum && !hasReExport) continue
        const sf = ts.createSourceFile(
          full,
          text,
          ts.ScriptTarget.Latest,
          false,
          entry.name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
        )
        const { enums, reExports } = extractConstEnumsFromSourceFile(sf)
        if (enums.size > 0) {
          enumIndex.set(full, enums)
          for (const name of enums.keys()) knownEnumNames.add(name)
        }
        if (reExports.size > 0) {
          reExportIndex.set(full, reExports)
        }
      }
    }
  }

  walk(SRC_ROOT)
}

function lookupExportedEnum(filePath, exportName, depth = 0) {
  if (depth > 5) return null
  const direct = enumIndex.get(filePath)?.get(exportName)
  if (direct) return direct
  const reExp = reExportIndex.get(filePath)?.get(exportName)
  if (reExp) {
    return lookupExportedEnum(reExp.target, reExp.exportedName, depth + 1)
  }
  return null
}

function collectBindings(nameNode, set) {
  if (!nameNode) return
  if (ts.isIdentifier(nameNode)) {
    set.add(nameNode.text)
  } else if (
    ts.isObjectBindingPattern(nameNode) ||
    ts.isArrayBindingPattern(nameNode)
  ) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) {
        collectBindings(el.name, set)
      }
    }
  }
}

function collectScopeShadowedNames(container, targetNames) {
  const shadowed = new Set()
  if (ts.isFunctionLike(container) && container.parameters) {
    for (const p of container.parameters) {
      collectBindings(p.name, shadowed)
    }
  }
  if (ts.isCatchClause(container) && container.variableDeclaration) {
    collectBindings(container.variableDeclaration.name, shadowed)
  }
  if (ts.isBlock(container)) {
    for (const st of container.statements) {
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          collectBindings(d.name, shadowed)
        }
      } else if (
        (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) &&
        st.name
      ) {
        shadowed.add(st.name.text)
      }
    }
  } else if (
    ts.isForStatement(container) ||
    ts.isForInStatement(container) ||
    ts.isForOfStatement(container)
  ) {
    if (
      container.initializer &&
      ts.isVariableDeclarationList(container.initializer)
    ) {
      for (const d of container.initializer.declarations) {
        collectBindings(d.name, shadowed)
      }
    }
  }
  // Keep only names we care about
  const relevant = new Set()
  for (const n of shadowed) {
    if (targetNames.has(n)) relevant.add(n)
  }
  return relevant
}

function formatLiteral(val, originalText) {
  let lit
  if (typeof val === 'string') {
    lit = JSON.stringify(val)
  } else if (val < 0) {
    lit = `(${val})`
  } else {
    lit = String(val)
  }
  // Preserve line count if the property access spanned multiple lines
  const nlCount = (originalText.match(/\n/g) || []).length
  if (nlCount > 0) {
    lit += '\n'.repeat(nlCount)
  }
  return lit
}

/**
 * Inline `const enum` member accesses in `source` for `fullFilePath`.
 * Returns `source` unchanged if no `const enum`s are in scope.
 */
function inlineConstEnums(source, fullFilePath) {
  if (
    (!fullFilePath.endsWith('.ts') && !fullFilePath.endsWith('.tsx')) ||
    fullFilePath.endsWith('.d.ts')
  ) {
    return source
  }

  if (enumIndex === null) {
    buildIndex()
  }

  // Fast pre-check: if the file doesn't declare a `const enum` and doesn't
  // contain any known enum name (even as an import), skip parsing entirely.
  const declaresLocal = source.includes('const enum ')
  if (!declaresLocal) {
    let maybeMatch = false
    for (const name of knownEnumNames) {
      if (source.includes(name)) {
        maybeMatch = true
        break
      }
    }
    if (!maybeMatch) return source
  }

  const sf = ts.createSourceFile(
    fullFilePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    fullFilePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )

  /** @type {Map<string, Map<string, number | string>>} */
  const inScope = new Map()

  if (declaresLocal) {
    const { enums } = extractConstEnumsFromSourceFile(sf)
    if (enums.size > 0) {
      enumIndex.set(fullFilePath, enums)
      for (const [name, members] of enums) {
        knownEnumNames.add(name)
        inScope.set(name, members)
      }
    }
  }

  const fileDir = path.dirname(fullFilePath)
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      stmt.importClause &&
      !stmt.importClause.isTypeOnly &&
      stmt.importClause.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings) &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const target = resolveTsFile(fileDir, stmt.moduleSpecifier.text)
      if (!target) continue
      for (const spec of stmt.importClause.namedBindings.elements) {
        if (spec.isTypeOnly) continue
        const exportedName = (spec.propertyName || spec.name).text
        const members = lookupExportedEnum(target, exportedName)
        if (members) {
          inScope.set(spec.name.text, members)
        }
      }
    }
  }

  if (inScope.size === 0) return source

  const targetNames = new Set(inScope.keys())
  /** @type {Array<{ start: number, end: number, text: string }>} */
  const replacements = []

  function isTypeOnlyNode(node) {
    return (
      ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isImportDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isEnumDeclaration(node)
    )
  }

  function visit(node, shadowed) {
    if (isTypeOnlyNode(node)) return

    let nextShadowed = shadowed
    if (
      ts.isBlock(node) ||
      ts.isFunctionLike(node) ||
      ts.isCatchClause(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node)
    ) {
      const added = collectScopeShadowedNames(node, targetNames)
      if (added.size > 0) {
        nextShadowed = new Set(shadowed)
        for (const n of added) nextShadowed.add(n)
      }
    }

    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      !nextShadowed.has(node.expression.text)
    ) {
      const members = inScope.get(node.expression.text)
      if (members && members.has(node.name.text)) {
        const val = members.get(node.name.text)
        const start = node.getStart(sf)
        const end = node.getEnd()
        replacements.push({
          start,
          end,
          text: formatLiteral(val, source.slice(start, end)),
        })
        return
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextShadowed))
  }

  visit(sf, new Set())

  if (replacements.length === 0) return source

  // Apply replacements from end to start so offsets stay valid
  replacements.sort((a, b) => b.start - a.start)
  let out = source
  for (const r of replacements) {
    out = out.slice(0, r.start) + r.text + out.slice(r.end)
  }
  return out
}

module.exports = { inlineConstEnums }
