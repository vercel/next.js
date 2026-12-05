import type { Rule, SourceCode } from 'eslint'
import { getPropertyName } from '@eslint-community/eslint-utils'

// Use the import's own references so aliases work and shadowed names are ignored.
// Call this on Program:exit, when ESLint has attached the AST's parent pointers.
export function* getImportedCalls(
  sourceCode: SourceCode,
  from: string,
  names: readonly string[]
) {
  for (const decl of sourceCode.ast.body) {
    if (decl.type !== 'ImportDeclaration' || decl.source.value !== from)
      continue
    for (const spec of decl.specifiers) {
      if (spec.type === 'ImportDefaultSpecifier') continue
      const imported =
        spec.type === 'ImportSpecifier'
          ? spec.imported.type === 'Identifier'
            ? spec.imported.name
            : String(spec.imported.value)
          : null
      if (imported !== null && !names.includes(imported)) continue

      const [binding] = sourceCode.getDeclaredVariables(spec)
      if (!binding) continue
      for (const ref of binding.references) {
        let callee = ref.identifier as Rule.Node
        let name = imported
        if (spec.type === 'ImportNamespaceSpecifier') {
          const member = callee.parent
          if (member.type !== 'MemberExpression' || member.object !== callee)
            continue
          name = getPropertyName(member)
          if (!names.includes(name)) continue
          callee = member
        }
        const call = callee.parent
        if (call.type === 'CallExpression' && call.callee === callee)
          yield { call, name }
      }
    }
  }
}
