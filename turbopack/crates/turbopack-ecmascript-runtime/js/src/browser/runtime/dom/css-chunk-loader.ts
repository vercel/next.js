/// <reference path="./runtime-backend-dom.ts" />

// This source is only emitted for browser runtimes that load dynamic CSS chunks
// (or in development mode where HMR reloads/unloads stylesheets).

/**
 * Returns all `<link>` elements in `<head>` whose `href` refers to `url`.
 * With `stylesheetsOnly`, only links whose `rel` is exactly `stylesheet`
 * (ASCII case-insensitive) are returned.
 */
function findChunkLinks(
  url: string,
  stylesheetsOnly: boolean = false
): HTMLLinkElement[] {
  const decodedUrl = decodeURI(url)
  const links = document.head.getElementsByTagName('link')
  const result: HTMLLinkElement[] = []
  for (let i = 0; i < links.length; i++) {
    const link = links[i]
    if (
      (!stylesheetsOnly ||
        link.getAttribute('rel')?.toLowerCase() === 'stylesheet') &&
      matchesChunkUrl(link.getAttribute('href'), url, decodedUrl)
    ) {
      result.push(link)
    }
  }
  return result
}

/**
 * Returns all `<link rel=stylesheet>` elements in `<head>` whose `href`
 * refers to `url`.
 */
function findChunkStylesheets(url: string): HTMLLinkElement[] {
  return findChunkLinks(url, true)
}

// eslint-disable-next-line no-unused-vars -- Called by the concatenated DOM runtime.
function startCssChunkLoad(
  sourceType: SourceType,
  chunkUrl: ChunkUrl,
  resolver: ChunkResolver,
  markRegistered: (resolver: ChunkResolver) => void,
  onError: (
    sourceType: SourceType,
    chunkUrl: ChunkUrl,
    resolver: ChunkResolver,
    error?: Error,
    reload?: () => void
  ) => void
) {
  const previousLinks = findChunkStylesheets(chunkUrl)
  if (previousLinks.length > 0) {
    // CSS chunks do not register themselves, and as such must be marked as
    // loaded instantly.
    markRegistered(resolver)
  } else {
    const createLink = () => {
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.crossOrigin = CROSS_ORIGIN
      link.href = chunkUrl
      link.onerror = () => {
        // Re-insert a fresh tag at the same position on retry to preserve
        // cascade order.
        const anchor = document.createComment('')
        link.replaceWith(anchor)
        onError(sourceType, chunkUrl, resolver, undefined, () =>
          anchor.replaceWith(createLink())
        )
      }
      link.onload = () => {
        // CSS chunks do not register themselves, and as such must be marked as
        // loaded instantly.
        markRegistered(resolver)
      }
      return link
    }
    // Append to the `head` for webpack compatibility.
    document.head.appendChild(createLink())
  }
}
