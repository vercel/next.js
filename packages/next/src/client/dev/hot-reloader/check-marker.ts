// `next check` opens a page with a marker in its hash to tell its own pages
// apart. Read once, when the page opens: a page that replaces its URL or
// navigates on mount would otherwise drop out of its check.
const opened =
  typeof window === 'undefined'
    ? null
    : /^#next-check-([0-9a-f]{8})(?:~(.*))?$/.exec(window.location.hash)
const marker = opened ? `#next-check-${opened[1]}` : undefined

/** The id of the check that opened this page, if one did. */
export const checkId = opened?.[1]

// A check of a path with a fragment carries it after the marker. The page is
// given the fragment it was asked for before its components read it.
if (opened && opened[2] !== undefined) {
  window.location.replace(`#${opened[2]}`)
}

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
