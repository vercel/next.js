import { addBasePath } from './add-base-path'
import { normalizePathTrailingSlash } from './normalize-trailing-slash'

/**
 * Function to correctly assign location to URL
 *
 * The method will add basePath, and will also correctly add location (including if it is a relative path)
 * @param location Location that should be added to the url
 * @param url Base URL to which the location should be assigned
 */
export function assignLocation(location: string, url: URL): URL {
  if (location.startsWith('.')) {
    const urlBase = url.origin + url.pathname
    const resolved = new URL(
      // In order for a relative path to be added to the current url correctly, the current url must end with a slash
      // new URL('./relative', 'https://example.com/subdir').href -> 'https://example.com/relative'
      // new URL('./relative', 'https://example.com/subdir/').href -> 'https://example.com/subdir/relative'
      (urlBase.endsWith('/') ? urlBase : urlBase + '/') + location
    )
    // Resolving '..' leaves a directory slash even when the app root is
    // served without one. A proxy may hide the base path entirely.
    const basePath = process.env.__NEXT_ROUTER_BASEPATH
    if (
      basePath &&
      !process.env.__NEXT_TRAILING_SLASH &&
      resolved.pathname === basePath + '/'
    ) {
      resolved.pathname = normalizePathTrailingSlash(resolved.pathname)
    }
    return resolved
  }

  return new URL(addBasePath(location), url.href)
}
