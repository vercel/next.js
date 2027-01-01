'use turbopack: no side effects'

import { pathHasPrefix } from '../shared/lib/router/utils/path-has-prefix'

export function hasBasePath(path: string): boolean {
  const basePath = (process.env.__NEXT_ROUTER_BASEPATH as string) || ''
  return basePath
    ? pathHasPrefix(path, basePath)
    : typeof path === 'string' && (path === '' || path.startsWith('/'))
}
