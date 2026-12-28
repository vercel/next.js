import { useLayoutEffect } from 'react'

declare global {
  interface Window {
    __styles?: Record<string, Record<string, string>>
  }
}

// Records the computed color of the page's `#<page>` and `#<page>-shared`
// elements on first mount, so tests can assert a page's stylesheets were
// applied before it first rendered after a client-side navigation.
export function useRecordStyles(page: string) {
  useLayoutEffect(() => {
    window.__styles ??= {}
    window.__styles[page] ??= Object.fromEntries(
      [page, `${page}-shared`].map((id) => [
        id,
        getComputedStyle(document.getElementById(id)!).color,
      ])
    )
  }, [page])
}
