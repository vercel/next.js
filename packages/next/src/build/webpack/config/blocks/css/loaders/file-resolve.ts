import type { ConfigurationContext } from '../../../utils'

export function cssFileResolve(
  url: string,
  _resourcePath: string,
  urlImports: ConfigurationContext['experimental']['urlImports']
) {
  if (url.startsWith('/')) {
    return false
  }
  if (!urlImports && /^[a-z][a-z0-9+.-]*:/i.test(url)) {
    return false
  }
  return true
}
