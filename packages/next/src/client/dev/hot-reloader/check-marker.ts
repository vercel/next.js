// `next experimental-check` opens a page with a marker in its hash to tell its own pages
// apart. Read once, when the page opens: a page that replaces its URL or
// navigates on mount would otherwise drop out of its check.
const opened =
  typeof window === 'undefined'
    ? null
    : /^#next-check-([0-9a-f]{8})(?:~(.*))?$/.exec(window.location.hash)
const marker = opened ? `#next-check-${opened[1]}` : undefined

/** The id of the check that opened this page, if one did. */
export const checkId = opened?.[1]

// The marker is the check's, not the page's: before the page's components
// read the URL, it is given the fragment it was asked for, which a check
// carries after the marker, or none.
if (opened && opened[2] !== undefined) {
  window.location.replace(`#${opened[2]}`)
} else if (opened) {
  // No fragment was asked for: the page opens without one, as a visit does.
  window.history.replaceState(
    window.history.state,
    '',
    window.location.pathname + window.location.search
  )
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
