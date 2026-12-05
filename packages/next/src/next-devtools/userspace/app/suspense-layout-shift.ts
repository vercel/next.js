/**
 * Warns when a streamed Suspense boundary's content has a different height
 * than its fallback and moves the content after it.
 *
 * While its content streams in, React marks a boundary in the document with a
 * `<!--$?-->` comment, the fallback, and a closing `<!--/$-->` comment. While
 * a boundary is pending we keep the height of its fallback and the position of
 * the elements after it. Once React reveals the content we measure again.
 *
 * Only boundaries that are still pending when this module runs are seen. The
 * reveal of a boundary during a client navigation leaves no marker to observe.
 */

// `$?` is a pending boundary. `$~` is one whose content has arrived and is
// queued to be revealed.
const PENDING = new Set(['$?', '$~'])
// A smaller change is not worth a warning: subpixel text and borders.
const MIN_PX = 4
// How many elements after a boundary are compared.
const MAX_FOLLOWERS = 12
const NOT_RENDERED = new Set(['SCRIPT', 'TEMPLATE', 'STYLE', 'LINK', 'META'])

// How long after a reveal the browser's layout shift entries are waited for.
const SCORE_WAIT_MS = 200

type Watched = {
  /** When the fallback was last measured, on the performance timeline. */
  at?: number
  height?: number
  followers?: [Element, number][]
  fallback?: string
}

export type SuspenseLayoutShift = {
  fallback: string
  fallbackHeight: number
  contentHeight: number
  moved: string
  movedBy: number
  /**
   * The layout shift score the browser recorded around the reveal, when it
   * recorded one. A background tab renders no frames and records none.
   */
  score?: number
}

/** The comment that closes the boundary `start` opens. */
function closingComment(start: Comment): Comment | null {
  let depth = 0
  for (let node = start.nextSibling; node; node = node.nextSibling) {
    if (node.nodeType !== Node.COMMENT_NODE) continue
    const data = (node as Comment).data
    if (data === '/$') {
      if (depth === 0) return node as Comment
      depth--
    } else if (data[0] === '$') {
      depth++
    }
  }
  return null
}

function heightBetween(start: Comment, end: Comment): number {
  const range = document.createRange()
  range.setStartAfter(start)
  range.setEndBefore(end)
  return range.getBoundingClientRect().height
}

/** Elements that follow the boundary in the document, nearest first. */
function followers(end: Comment): Element[] {
  const found: Element[] = []
  for (
    let node: Node | null = end;
    node && node !== document.body && found.length < MAX_FOLLOWERS;
    node = node.parentNode
  ) {
    for (
      let sibling = node.nextSibling;
      sibling && found.length < MAX_FOLLOWERS;
      sibling = sibling.nextSibling
    ) {
      if (
        sibling.nodeType === Node.ELEMENT_NODE &&
        !NOT_RENDERED.has((sibling as Element).tagName) &&
        !(sibling as HTMLElement).hidden
      ) {
        found.push(sibling as Element)
      }
    }
  }
  return found
}

function describe(element: Element): string {
  const id = element.id ? `#${element.id}` : ''
  const className = element.classList[0] ? `.${element.classList[0]}` : ''
  return `<${element.tagName.toLowerCase()}${id}${className}>`
}

const pageTop = (element: Element) =>
  element.getBoundingClientRect().top + window.scrollY

function firstRendered(start: Comment, end: Comment): Element | null {
  for (
    let node = start.nextSibling;
    node && node !== end;
    node = node.nextSibling
  ) {
    if (
      node.nodeType === Node.ELEMENT_NODE &&
      !NOT_RENDERED.has((node as Element).tagName)
    ) {
      return node as Element
    }
  }
  return null
}

const DOCS_URL =
  'https://nextjs.org/docs/app/guides/streaming#choosing-a-fallback'

export function formatSuspenseLayoutShift(shift: SuspenseLayoutShift): string {
  const direction = shift.movedBy > 0 ? 'down' : 'up'
  const score = shift.score
    ? ` Layout shift score: ${shift.score.toFixed(3)}.`
    : ''
  return (
    `A Suspense boundary changed height when its content arrived: the fallback (${shift.fallback}) was ${shift.fallbackHeight}px tall and the content is ${shift.contentHeight}px. ` +
    `${shift.moved} after it moved ${Math.abs(shift.movedBy)}px ${direction}.${score} ` +
    `Give the fallback the same height as the content, or reserve the space, so the page does not shift while it loads. ` +
    `Learn more: ${DOCS_URL}`
  )
}

export function watchSuspenseLayoutShifts(
  report: (shift: SuspenseLayoutShift) => void = (shift) =>
    console.warn(formatSuspenseLayoutShift(shift))
): () => void {
  const watched = new Map<Comment, Watched>()

  // The browser's own record of what moved, to put a score on a warning. Kept
  // only while a boundary is pending or a warning waits for its score.
  const shifts: { startTime: number; value: number }[] = []
  let waitingForScore = 0
  const scoreInUse = () => watched.size > 0 || waitingForScore > 0
  let shiftObserver: PerformanceObserver | undefined
  // Not every browser reports layout shifts, and one that does not logs a warning of its own
  // when asked to observe them. The warning then has no score.
  if (
    typeof PerformanceObserver !== 'undefined' &&
    PerformanceObserver.supportedEntryTypes?.includes('layout-shift')
  ) {
    shiftObserver = new PerformanceObserver((list) => {
      if (!scoreInUse()) return
      for (const entry of list.getEntries() as any[]) {
        if (!entry.hadRecentInput) {
          shifts.push({ startTime: entry.startTime, value: entry.value })
        }
      }
    })
    shiftObserver.observe({ type: 'layout-shift', buffered: true })
  }

  // The browser reports a shift after the frame that shows it, so the warning
  // waits a moment for its score.
  const reportWithScore = (shift: SuspenseLayoutShift, since: number) => {
    waitingForScore++
    setTimeout(() => {
      const score = shifts
        .filter((entry) => entry.startTime >= since)
        .reduce((sum, entry) => sum + entry.value, 0)
      waitingForScore--
      if (!scoreInUse()) shifts.length = 0
      report(score > 0 ? { ...shift, score } : shift)
    }, SCORE_WAIT_MS)
  }

  const measure = () => {
    const comments = document.createNodeIterator(
      document.documentElement,
      NodeFilter.SHOW_COMMENT
    )
    for (let node; (node = comments.nextNode()); ) {
      const comment = node as Comment
      if (PENDING.has(comment.data) && !watched.has(comment)) {
        watched.set(comment, {})
      }
    }

    for (const [start, state] of watched) {
      const end = closingComment(start)
      if (!start.isConnected || !end) {
        watched.delete(start)
        continue
      }
      if (PENDING.has(start.data)) {
        const fallback = firstRendered(start, end)
        state.at = performance.now()
        state.height = heightBetween(start, end)
        state.followers = followers(end).map((el) => [el, pageTop(el)])
        state.fallback = fallback ? describe(fallback) : 'no element'
        continue
      }

      // Revealed, or failed and client rendered. Either way it is done.
      watched.delete(start)
      if (start.data !== '$' || state.height === undefined) continue

      const contentHeight = heightBetween(start, end)
      let moved: [Element, number] | undefined
      for (const [element, was] of state.followers ?? []) {
        if (!element.isConnected) continue
        const by = Math.round(pageTop(element) - was)
        if (!moved || Math.abs(by) > Math.abs(moved[1])) moved = [element, by]
      }
      if (
        Math.abs(contentHeight - state.height) > MIN_PX &&
        moved &&
        Math.abs(moved[1]) > MIN_PX
      ) {
        const shift: SuspenseLayoutShift = {
          fallback: state.fallback ?? 'no element',
          fallbackHeight: Math.round(state.height),
          contentHeight: Math.round(contentHeight),
          moved: describe(moved[0]),
          movedBy: moved[1],
        }
        reportWithScore(shift, state.at ?? 0)
      }
    }
    if (!scoreInUse()) shifts.length = 0
  }

  // Measure when the document changes (the stream adding nodes, React
  // revealing a boundary) and, while a boundary is pending, on a slow timer for
  // layout that changes without a mutation. Not on animation frames: they do
  // not run in a background tab.
  const observer = new MutationObserver(measure)
  observer.observe(document, {
    childList: true,
    subtree: true,
    characterData: true,
  })
  const timer = setInterval(() => {
    if (watched.size > 0) measure()
  }, 100)
  measure()

  return () => {
    observer.disconnect()
    shiftObserver?.disconnect()
    clearInterval(timer)
  }
}
