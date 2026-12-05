type Shift = PerformanceEntry & {
  value: number
  hadRecentInput: boolean
  sources?: Array<{
    node?: Node | null
    previousRect: DOMRectReadOnly
    currentRect: DOMRectReadOnly
  }>
}

// Inspect the browser's buffered entries in the current document. Call after
// asserting that the UI under investigation has settled, before leaving it.
export async function readLayoutShifts(page: {
  evaluate<T>(fn: () => T): Promise<T>
}) {
  return page.evaluate(() => {
    if (
      typeof PerformanceObserver === 'undefined' ||
      !PerformanceObserver.supportedEntryTypes?.includes('layout-shift')
    ) {
      return { supported: false as const, maxSessionScore: null, entries: [] }
    }
    const observer = new PerformanceObserver(() => {})
    observer.observe({ type: 'layout-shift', buffered: true })
    const records = observer.takeRecords() as Shift[]
    observer.disconnect()
    // Identify a moved node without collecting text, attributes or user data.
    function location(node: Node | null | undefined) {
      const parts: string[] = []
      let element = node instanceof Element ? node : node?.parentElement
      for (let i = 0; element && i < 4; i++, element = element.parentElement) {
        let index = 1
        for (
          let prev = element.previousElementSibling;
          prev;
          prev = prev.previousElementSibling
        ) {
          if (prev.localName === element.localName) index++
        }
        parts.unshift(element.localName + ':nth-of-type(' + index + ')')
      }
      return parts.length ? parts.join(' > ') : null
    }
    let maxSessionScore = 0,
      session = 0,
      first = -Infinity,
      last = -Infinity
    const entries = records.map((entry) => {
      if (!entry.hadRecentInput) {
        if (entry.startTime - first >= 5000 || entry.startTime - last >= 1000) {
          session = 0
          first = entry.startTime
        }
        session += entry.value
        maxSessionScore = Math.max(maxSessionScore, session)
        last = entry.startTime
      }
      return {
        atMs: entry.startTime,
        score: entry.value,
        hadRecentInput: entry.hadRecentInput,
        moved: (entry.sources ?? []).map(
          ({ node, previousRect, currentRect }) => ({
            element: location(node),
            from: {
              x: previousRect.x,
              y: previousRect.y,
              width: previousRect.width,
              height: previousRect.height,
            },
            to: {
              x: currentRect.x,
              y: currentRect.y,
              width: currentRect.width,
              height: currentRect.height,
            },
          })
        ),
      }
    })
    return { supported: true as const, maxSessionScore, entries }
  })
}
