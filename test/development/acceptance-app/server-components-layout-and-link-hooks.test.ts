import { setupHookTests } from './server-components-navigation-hooks.util'

describe('Error Overlay for server components', () => {
  const checkHook = setupHookTests()

  describe('Next.js navigation client hooks called in Server Component', () => {
    checkHook('next/navigation', [
      'useSelectedLayoutSegment',
      'useSelectedLayoutSegments',
    ])
  })

  describe('Next.js link client hooks called in Server Component', () => {
    checkHook('next/link', ['useLinkStatus'])
  })
})
