import { addPathPrefix } from '../shared/lib/router/utils/add-path-prefix'
import { normalizePathTrailingSlash } from './normalize-trailing-slash'

export function addBasePath(path: string, required?: boolean): string {
  const basePath = process.env.__NEXT_ROUTER_BASEPATH as string
  return normalizePathTrailingSlash(
    !basePath || (process.env.__NEXT_MANUAL_CLIENT_BASE_PATH && !required)
      ? path
      : addPathPrefix(path, basePath)
  )
}
