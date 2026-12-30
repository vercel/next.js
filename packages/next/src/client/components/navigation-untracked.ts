import { useContext } from 'react'
import { PathnameContext } from '../../shared/lib/hooks-client-context.shared-runtime'
import { workUnitAsyncStorage } from './server-async-storage'

/**
 * This returns a `null` value if there are any unknown route parameters, and
 * otherwise returns the pathname from the context. This is an alternative to
 * `usePathname` that is used in the error boundary to avoid rendering the
 * error boundary when there are unknown route parameters. This doesn't throw
 * when accessed with unknown route parameters.
 *
 * @returns
 *
 * @internal
 */
export function useUntrackedPathname(): string | null {
  // The AsyncLocalStorage module is aliased to undefined in browser builds via
  // `./server-async-storage.browser`.
  const workUnitStore = workUnitAsyncStorage?.getStore()
  if (workUnitStore) {
    switch (workUnitStore.type) {
      case 'prerender':
      case 'prerender-client':
      case 'validation-client':
        if (workUnitStore.fallbackRouteParams?.size) return null
        break
      case 'prerender-runtime':
      case 'prerender-legacy':
      case 'request':
      case 'cache':
      case 'private-cache':
      case 'unstable-cache':
      case 'build-time-generator':
        break
      default:
        workUnitStore satisfies never
    }
  }

  // eslint-disable-next-line react-hooks/rules-of-hooks
  return useContext(PathnameContext)
}
