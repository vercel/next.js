import type { Playwright } from 'e2e-utils'

export function observeNodeAppearances(browser: Playwright, ids: string[]) {
  // Record whether each Suspense fallback ever enters the DOM during the
  // upcoming navigation. We inspect added nodes rather than the live DOM, so
  // a fallback that's added and then quickly replaced is still caught.
  type SeenCounts = Record<string, number>
  type ObservedWindow = Window & { __seenNodes?: SeenCounts }

  const observe = () =>
    browser.eval((ids: string[]) => {
      const seen: SeenCounts = Object.fromEntries(ids.map((id) => [id, 0]))

      ;(window as ObservedWindow).__seenNodes = seen
      const check = (node: Node) => {
        if (!(node instanceof Element)) {
          return
        }
        for (const id of ids) {
          if (node.id === id || node.querySelector(`#${id}`)) {
            seen[id] += 1
          }
        }
      }
      new MutationObserver((records) => {
        records.forEach((record) => record.addedNodes.forEach(check))
      }).observe(document.body, { childList: true, subtree: true })
    }, ids)

  const getResult = async (): Promise<SeenCounts> => {
    const seen: SeenCounts | undefined = await browser.eval(
      () => (window as ObservedWindow).__seenNodes
    )
    if (!seen) {
      throw new Error('Must call observe() before calling getResult()')
    }
    return seen
  }

  return { observe, getResult }
}
