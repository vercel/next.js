import { defineRule } from '../utils/define-rule'
import { getImportedCalls } from '../utils/imported-calls'

const url = 'https://nextjs.org/docs/app/api-reference/functions/updateTag'

const ROUTE_HANDLER = /(^|[\\/])route\.[cm]?[jt]sx?$/

export default defineRule({
  meta: {
    type: 'problem',
    docs: {
      description: 'Prevent `updateTag()` calls in Route Handlers.',
      recommended: true,
      url,
    },
    schema: [],
    messages: {
      routeHandler:
        '`updateTag()` can only be called in a Server Action and throws in a Route Handler. Use `revalidateTag()` here. See: ' +
        url,
    },
  },
  create(context) {
    if (!ROUTE_HANDLER.test(context.filename)) return {}
    const { sourceCode } = context
    return {
      'Program:exit'() {
        for (const { call } of getImportedCalls(sourceCode, 'next/cache', [
          'updateTag',
        ])) {
          context.report({ node: call, messageId: 'routeHandler' })
        }
      },
    }
  },
})
