'use turbopack: no side effects'

import { hasBasePath } from './has-base-path'

export function removeBasePath(path: string): string {
  const basePath = process.env.__NEXT_ROUTER_BASEPATH as string
  // Can't trim the basePath if it has zero length!
  if (!basePath) return path

  if (process.env.__NEXT_MANUAL_CLIENT_BASE_PATH && !hasBasePath(path)) {
    return path
  }

  path = path.slice(basePath.length)
  return path.startsWith('/') ? path : `/${path}`
}
