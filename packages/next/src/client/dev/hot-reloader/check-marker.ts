// `next check` opens a page with a marker in its hash to tell its own pages
// apart. Read once, when the page opens: a page that replaces its URL or
// navigates on mount would otherwise drop out of its check.
const marker =
  typeof window === 'undefined'
    ? undefined
    : /^#next-check-[0-9a-f]{8}$/.exec(window.location.hash)?.[0]

/**
 * The address of the page as a check of it looks for it: with the marker the
 * page was opened with, whatever the page has done to its URL since.
 */
export function addressForCheck(): string {
  if (!marker || window.location.hash === marker) return window.location.href
  const url = new URL(window.location.href)
  url.hash = marker
  return url.href
}
