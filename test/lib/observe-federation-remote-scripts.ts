import type { Page } from 'playwright'

export function observeRemoteScripts(remoteEntry: string) {
  return async (page: Page) => {
    await page.addInitScript((entry) => {
      // Observe the entire document before hydration. The runtime can remove
      // loaded scripts, and the browser can coalesce their resource requests.
      let count = 0
      const countScripts = (records: MutationRecord[]) => {
        for (const { addedNodes } of records) {
          for (const node of addedNodes) {
            if (node instanceof HTMLScriptElement && node.src === entry) {
              count++
            }
          }
        }
      }
      const observer = new MutationObserver(countScripts)
      observer.observe(document, { childList: true, subtree: true })
      Reflect.set(window, '__countFederationRemoteScripts', () => {
        countScripts(observer.takeRecords())
        return count
      })
    }, remoteEntry)
  }
}
