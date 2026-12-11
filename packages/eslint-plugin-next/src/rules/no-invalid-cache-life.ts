import type { ObjectExpression } from 'estree'
import { getPropertyName } from '@eslint-community/eslint-utils'
import { defineRule } from '../utils/define-rule'
import { getImportedCalls } from '../utils/imported-calls'
import { unwrapTypeExpression } from '../utils/unwrap-type-expression'

const url =
  'https://nextjs.org/docs/app/api-reference/functions/cacheLife#expire'

function getDuration(profile: ObjectExpression, name: string) {
  // Only the last write to a property counts. A later spread or unknown key
  // could overwrite an earlier literal.
  for (let i = profile.properties.length - 1; i >= 0; i--) {
    const prop = profile.properties[i]
    if (prop.type === 'SpreadElement') return
    const key = getPropertyName(prop)
    if (key === null) return
    if (key !== name) continue

    let value = unwrapTypeExpression(prop.value)
    let sign = 1
    if (
      value.type === 'UnaryExpression' &&
      (value.operator === '-' || value.operator === '+')
    ) {
      sign = value.operator === '-' ? -1 : 1
      value = unwrapTypeExpression(value.argument)
    }
    if (
      value.type === 'Literal' &&
      typeof value.value === 'number' &&
      Number.isFinite(value.value)
    ) {
      return { node: prop.value, seconds: sign * value.value }
    }
    return
  }
}

export default defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Prevent cacheLife profiles from expiring before they revalidate.',
      recommended: true,
      url,
    },
    schema: [],
    messages: {
      expiresFirst:
        '`cacheLife()` expires after {{expire}} seconds but revalidates after {{revalidate}} seconds. Set `expire` to at least `revalidate`, or shorten `revalidate`. See: ' +
        url,
    },
  },
  create(context) {
    return {
      'Program:exit'() {
        for (const { call } of getImportedCalls(
          context.sourceCode,
          'next/cache',
          ['cacheLife']
        )) {
          const argument = call.arguments[0]
          if (!argument) continue
          const profile = unwrapTypeExpression(argument)
          if (profile.type !== 'ObjectExpression') continue
          const revalidate = getDuration(profile, 'revalidate')
          const expire = getDuration(profile, 'expire')
          if (expire && revalidate && revalidate.seconds > expire.seconds) {
            context.report({
              node: expire.node,
              messageId: 'expiresFirst',
              data: {
                expire: String(expire.seconds),
                revalidate: String(revalidate.seconds),
              },
            })
          }
        }
      },
    }
  },
})
