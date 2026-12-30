import { isBotClient } from '../../shared/lib/router/utils/is-bot'
import { addBasePath } from '../add-base-path'

export function isExternalURL(url: URL) {
  return url.origin !== window.location.origin
}

export function createPrefetchURL(href: string): URL | null {
  // Don't prefetch for bots as they don't navigate.
  if (isBotClient(window.navigator.userAgent)) {
    return null
  }

  let url: URL
  try {
    url = new URL(addBasePath(href), window.location.href)
  } catch {
    throw new Error(
      `Cannot prefetch '${href}' because it cannot be converted to a URL.`
    )
  }

  if (process.env.NODE_ENV === 'development' || isExternalURL(url)) {
    return null
  }

  return url
}
