// Build-time `const enum` and primitive `export const` inliner for
// `packages/next/taskfile-swc.js`.
//
// SWC compiles single files in isolation, so TypeScript `const enum`s compile
// to runtime IIFE objects and unmangled property accesses (`PrefetchHint.X`),
// and cross-module primitive `export const`s (bitmasks, numeric sentinels,
// short protocol/header strings) remain cross-module runtime imports.
// Inlining resolved `const enum` member accesses and imported pure primitive
// `export const`s before SWC runs lets SWC elide now-unused imports, lets
// bundlers tree-shake constant-only modules, and unlocks constant folding.

const fs = require('fs')
const path = require('path')
const ts = require('typescript')

const SRC_ROOT = path.join(__dirname, 'src')
const MAX_INLINE_STRING_LEN = 32

/** @type {Map<string, Map<string, Map<string, number | string>>> | null} */
let enumIndex = null
/** @type {Map<string, Map<string, number | string>> | null} */
let constIndex = null
/** @type {Map<string, Map<string, { target: string, exportedName: string }>> | null} */
let reExportIndex = null
/** @type {Set<string> | null} */
let knownNames = null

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

function evalConstExpr(node, localMembers, fileEnums, fileConsts) {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return evalConstExpr(node.expression, localMembers, fileEnums, fileConsts)
  }
  if (ts.isNumericLiteral(node)) {
    return Number(node.text)
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  if (ts.isPrefixUnaryExpression(node)) {
    const v = evalConstExpr(node.operand, localMembers, fileEnums, fileConsts)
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
    const l = evalConstExpr(node.left, localMembers, fileEnums, fileConsts)
    const r = evalConstExpr(node.right, localMembers, fileEnums, fileConsts)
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
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    return fileEnums?.get(node.expression.text)?.get(node.name.text)
  }
  if (ts.isIdentifier(node)) {
    if (localMembers?.has(node.text)) return localMembers.get(node.text)
    if (fileConsts?.has(node.text)) return fileConsts.get(node.text)
  }
  return undefined
}

function isSafeInlineConst(val) {
  return (
    (typeof val === 'number' && Number.isFinite(val)) ||
    (typeof val === 'string' && val.length <= MAX_INLINE_STRING_LEN)
  )
}

function extractFromSourceFile(sf) {
  /** @type {Map<string, Map<string, number | string>>} */
  const enums = new Map()
  /** @type {Map<string, number | string>} */
  const consts = new Map()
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
          const val = evalConstExpr(m.initializer, members, enums, consts)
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
      ts.isVariableStatement(stmt) &&
      (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
      stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      !stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)
    ) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue
        const val = evalConstExpr(decl.initializer, null, enums, consts)
        if (isSafeInlineConst(val)) {
          consts.set(decl.name.text, val)
        }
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
  return { enums, consts, reExports }
}

function buildIndex() {
  enumIndex = new Map()
  constIndex = new Map()
  reExportIndex = new Map()
  knownNames = new Set()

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
        const hasExportConst = text.includes('export const ')
        const hasReExport =
          text.includes('export {') && text.includes('} from ')
        if (!hasConstEnum && !hasExportConst && !hasReExport) continue
        const sf = ts.createSourceFile(
          full,
          text,
          ts.ScriptTarget.Latest,
          false,
          entry.name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
        )
        const { enums, consts, reExports } = extractFromSourceFile(sf)
        if (enums.size > 0) {
          enumIndex.set(full, enums)
          for (const name of enums.keys()) knownNames.add(name)
        }
        if (consts.size > 0) {
          constIndex.set(full, consts)
          for (const name of consts.keys()) knownNames.add(name)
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

function lookupExportedConst(filePath, exportName, depth = 0) {
  if (depth > 5) return undefined
  const directMap = constIndex.get(filePath)
  if (directMap?.has(exportName)) return directMap.get(exportName)
  const reExp = reExportIndex.get(filePath)?.get(exportName)
  if (reExp) {
    return lookupExportedConst(reExp.target, reExp.exportedName, depth + 1)
  }
  return undefined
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
  const relevant = new Set()
  for (const n of shadowed) {
    if (targetNames.has(n)) relevant.add(n)
  }
  return relevant
}

function formatLiteral(val, originalText, parent) {
  let lit
  if (typeof val === 'string') {
    lit = JSON.stringify(val)
  } else if (val < 0 || (parent && ts.isPropertyAccessExpression(parent))) {
    lit = `(${val})`
  } else {
    lit = String(val)
  }
  const nlCount = (originalText.match(/\n/g) || []).length
  if (nlCount > 0) {
    lit += '\n'.repeat(nlCount)
  }
  return lit
}

function isNonValueIdentifierPosition(node) {
  const p = node.parent
  if (!p) return true
  if (ts.isPropertyAccessExpression(p) && p.name === node) return true
  if (ts.isPropertyAssignment(p) && p.name === node) return true
  if (
    (ts.isMethodDeclaration(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isPropertySignature(p) ||
      ts.isGetAccessorDeclaration(p) ||
      ts.isSetAccessorDeclaration(p)) &&
    p.name === node
  ) {
    return true
  }
  if (ts.isVariableDeclaration(p) && p.name === node) return true
  if (ts.isParameter(p) && p.name === node) return true
  if (
    (ts.isFunctionDeclaration(p) ||
      ts.isFunctionExpression(p) ||
      ts.isClassDeclaration(p) ||
      ts.isClassExpression(p)) &&
    p.name === node
  ) {
    return true
  }
  if (ts.isBindingElement(p) && (p.name === node || p.propertyName === node)) {
    return true
  }
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return true
  if (
    ts.isExportSpecifier(p) ||
    ts.isImportSpecifier(p) ||
    ts.isImportClause(p) ||
    ts.isNamespaceImport(p) ||
    ts.isMetaProperty(p)
  ) {
    return true
  }
  if (ts.isJsxAttribute(p) && p.name === node) return true
  if (
    (ts.isJsxOpeningElement(p) ||
      ts.isJsxClosingElement(p) ||
      ts.isJsxSelfClosingElement(p)) &&
    p.tagName === node
  ) {
    return true
  }
  if (
    ts.isBinaryExpression(p) &&
    p.left === node &&
    p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  ) {
    return true
  }
  if (
    (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) &&
    (p.operator === ts.SyntaxKind.PlusPlusToken ||
      p.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    return true
  }
  return false
}

/**
 * Inline `const enum` member accesses and imported pure primitive `export const`
 * identifiers in `source` for `fullFilePath`.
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

  const declaresLocal = source.includes('const enum ')
  if (!declaresLocal && !source.includes(' from ')) {
    return source
  }

  const sf = ts.createSourceFile(
    fullFilePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    fullFilePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )

  /** @type {Map<string, Map<string, number | string>>} */
  const inScopeEnums = new Map()
  /** @type {Map<string, number | string>} */
  const inScopeConsts = new Map()

  if (declaresLocal) {
    const { enums } = extractFromSourceFile(sf)
    if (enums.size > 0) {
      enumIndex.set(fullFilePath, enums)
      for (const [name, members] of enums) {
        knownNames.add(name)
        inScopeEnums.set(name, members)
      }
    }
  }

  // Scope primitive `export const` inlining to browser client code (`src/client/`)
  // so server/build files retain their import structure for `@vercel/nft` file tracing.
  const allowConstInlining =
    fullFilePath.includes(`${path.sep}src${path.sep}client${path.sep}`) ||
    fullFilePath.includes('/src/client/')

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
          inScopeEnums.set(spec.name.text, members)
          continue
        }
        if (allowConstInlining) {
          const constVal = lookupExportedConst(target, exportedName)
          if (constVal !== undefined) {
            inScopeConsts.set(spec.name.text, constVal)
          }
        }
      }
    }
  }

  if (inScopeEnums.size === 0 && inScopeConsts.size === 0) return source

  const targetNames = new Set([...inScopeEnums.keys(), ...inScopeConsts.keys()])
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
      const members = inScopeEnums.get(node.expression.text)
      if (members && members.has(node.name.text)) {
        const val = members.get(node.name.text)
        const start = node.getStart(sf)
        const end = node.getEnd()
        replacements.push({
          start,
          end,
          text: formatLiteral(val, source.slice(start, end), node.parent),
        })
        return
      }
    }

    if (
      inScopeConsts.size > 0 &&
      ts.isIdentifier(node) &&
      inScopeConsts.has(node.text) &&
      !nextShadowed.has(node.text) &&
      !isNonValueIdentifierPosition(node)
    ) {
      const val = inScopeConsts.get(node.text)
      const start = node.getStart(sf)
      const end = node.getEnd()
      if (ts.isShorthandPropertyAssignment(node.parent)) {
        replacements.push({
          start,
          end,
          text: `${node.text}: ${formatLiteral(val, '', null)}`,
        })
      } else {
        replacements.push({
          start,
          end,
          text: formatLiteral(val, source.slice(start, end), node.parent),
        })
      }
      return
    }

    ts.forEachChild(node, (child) => visit(child, nextShadowed))
  }

  visit(sf, new Set())

  if (replacements.length === 0) return source

  replacements.sort((a, b) => b.start - a.start)
  let out = source
  for (const r of replacements) {
    out = out.slice(0, r.start) + r.text + out.slice(r.end)
  }
  return out
}

module.exports = { inlineConstEnums }
