/**
 * Measures streamed Suspense boundaries for the layout shift warning: the
 * height of each fallback and where the elements after it are while the
 * boundary is pending, and the same once React reveals its content.
 *
 * This runs from an inline script in the document, before the page's own
 * scripts have loaded. A boundary whose content arrives before those scripts
 * start would otherwise never be seen: its fallback is already gone. The
 * warning itself is written by `suspense-layout-shift.ts`, which reads what
 * was recorded here once it has loaded.
 *
 * `recordSuspenseReveals` is sent to the page as its own source text, so it
 * must not use anything declared outside its body, including helpers the
 * compiler adds for newer syntax (no object spread, no async functions).
 */

export type Movement = { element: Element; by: number }

export type SuspenseReveal = {
  fallback: string
  fallbackHeight: number
  contentHeight: number
  /** The element that holds the boundary, when it is not the body. */
  parent?: string
  /** The first element of the revealed content, as the warning names it. */
  content?: string
  /**
   * The value of the attribute that allows this boundary's shift, or `null`
   * when nothing allows it.
   */
  allowedReason: string | null
  /** The movements that can be associated with this boundary. */
  candidates: Movement[]
  revealedAt: number
  revealed?: Element
  /** The fallback itself. React takes it off the page at the reveal. */
  was?: Element
  /** The fallback and its parent as boundaries are counted together. */
  kind: { fallback: string; parent?: string }
  marker: Comment
}

export type SuspenseRevealRecorder = {
  /** Reveals nobody has taken yet. */
  reveals: SuspenseReveal[]
  /** Set by the reader. Until then reveals are kept in `reveals`. */
  onReveal?: (reveal: SuspenseReveal) => void
  /** Called when no boundary is pending and none can arrive. */
  onIdle?: () => void
  idle: boolean
  /** Whether the element is in the fallback of a boundary still loading. */
  inPendingFallback(element: Element): boolean
  /** An element as the warning names it. */
  describe(element: Element, kind?: boolean): string
  stop(): void
}

/** Where the inline script leaves its recorder for the page's scripts. */
export const SUSPENSE_REVEALS_GLOBAL = '__next_suspense_reveals'

export function recordSuspenseReveals(): SuspenseRevealRecorder {
  // `$?` is a pending boundary. `$~` is one whose content has arrived and is
  // queued to be revealed.
  const PENDING = new Set(['$?', '$~'])
  // A smaller change is not worth a warning: subpixel text and borders.
  const MIN_PX = 4
  // How many elements after a boundary are compared.
  const MAX_FOLLOWERS = 12
  const NOT_RENDERED = new Set(['SCRIPT', 'TEMPLATE', 'STYLE', 'LINK', 'META'])
  // Marks a shift as intended. On the fallback's element it allows that
  // boundary; on an element around boundaries it allows all of them.
  const ALLOW_ATTRIBUTE = 'data-nextjs-allow-layout-shift'
  const NO_ELEMENT = 'no element'

  type Watched = {
    height?: number
    hasFallbackBox?: boolean
    followers?: {
      element: Element
      /** Distance below the boundary, excluding movement from above it. */
      offset: number
      /** Position in the document, independent of scrolling. */
      documentTop: number
    }[]
    fallback?: string
    kind?: { fallback: string; parent?: string }
    fallbackElement?: Element
    parent?: string
  }

  /** The value of the attribute that allows this boundary's shift, if one does. */
  function allowedBy(
    fallback: Element | undefined,
    parent: Element | null
  ): string | null {
    // The fallback has left the page, so it no longer has the boundary's parent
    // above it: ask each.
    const by =
      fallback?.closest(`[${ALLOW_ATTRIBUTE}]`) ??
      parent?.closest(`[${ALLOW_ATTRIBUTE}]`)
    return by ? (by.getAttribute(ALLOW_ATTRIBUTE) ?? '') : null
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

  /**
   * The rectangles of what an element with `display: contents` holds. Such an
   * element has no box of its own, and a range that selects it leaves out the
   * boxes of its children.
   */
  function contentsRects(node: Node, rects: DOMRect[]): void {
    if (
      node.nodeType !== Node.ELEMENT_NODE ||
      NOT_RENDERED.has((node as Element).tagName) ||
      (node as Element).getClientRects().length > 0 ||
      getComputedStyle(node as Element).display !== 'contents'
    ) {
      return
    }
    const range = document.createRange()
    range.selectNodeContents(node)
    if (range.getClientRects().length > 0) {
      rects.push(range.getBoundingClientRect())
    }
    for (const child of node.childNodes) {
      contentsRects(child, rects)
    }
  }

  function boxBetween(start: Comment, end: Comment): DOMRect | null {
    const rects: DOMRect[] = []
    const range = document.createRange()
    range.setStartAfter(start)
    range.setEndBefore(end)
    // A boundary with nothing rendered in it has no box, and its rectangle would
    // be at the top left of the viewport.
    if (range.getClientRects().length > 0) {
      rects.push(range.getBoundingClientRect())
    }
    for (
      let node = start.nextSibling;
      node && node !== end;
      node = node.nextSibling
    ) {
      contentsRects(node, rects)
    }
    if (rects.length < 2) return rects[0] ?? null
    const left = Math.min(...rects.map((rect) => rect.left))
    const top = Math.min(...rects.map((rect) => rect.top))
    const right = Math.max(...rects.map((rect) => rect.right))
    const bottom = Math.max(...rects.map((rect) => rect.bottom))
    return new DOMRect(left, top, right - left, bottom - top)
  }

  /** Whether the element takes space on the page. */
  function hasBox(element: Element): boolean {
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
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
          !(sibling as HTMLElement).hidden &&
          // The route announcer and the dev overlay's own elements.
          !(sibling as Element).tagName.startsWith('NEXT') &&
          hasBox(sibling as Element)
        ) {
          // The boundary doesn't control the viewport position of these boxes.
          const { position } = getComputedStyle(sibling as Element)
          if (position !== 'fixed' && position !== 'sticky') {
            found.push(sibling as Element)
          }
        }
      }
    }
    return found
  }

  /**
   * An element as the warning names it. Utility classes can make unrelated
   * elements read the same, so one without an id is named by its `data-testid`
   * when it has one. `kind` leaves the test id out: boundaries are counted
   * together by tag, id and class, and the rows of a list are the same kind of
   * fallback whatever test id each has.
   */
  function describe(element: Element, kind = false): string {
    const tag = element.tagName.toLowerCase()
    const id = element.id ? `#${element.id}` : ''
    const className = element.classList[0] ? `.${element.classList[0]}` : ''
    const testId = kind || id ? null : element.getAttribute('data-testid')
    return testId
      ? `<${tag}[data-testid="${testId.slice(0, 60)}"]>`
      : `<${tag}${id}${className}>`
  }

  /** A fallback that is only text, such as `fallback="Loading…"`, quoted. */
  function textBetween(start: Comment, end: Comment): string | null {
    for (
      let node = start.nextSibling;
      node && node !== end;
      node = node.nextSibling
    ) {
      const text =
        node.nodeType === Node.TEXT_NODE ? node.textContent?.trim() : ''
      if (text) {
        return `"${text.length > 24 ? `${text.slice(0, 24)}…` : text}"`
      }
    }
    return null
  }

  const top = (element: Element) => element.getBoundingClientRect().top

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

  const watched = new Map<Comment, Watched>()
  let stopped = false

  const recorder: SuspenseRevealRecorder = {
    reveals: [],
    idle: false,
    inPendingFallback(element) {
      for (const start of watched.keys()) {
        const end = closingComment(start)
        if (
          end &&
          start.compareDocumentPosition(element) &
            Node.DOCUMENT_POSITION_FOLLOWING &&
          end.compareDocumentPosition(element) &
            Node.DOCUMENT_POSITION_PRECEDING
        ) {
          return true
        }
      }
      return false
    },
    describe,
    stop() {
      if (stopped) return
      stopped = true
      observer.disconnect()
      clearInterval(timer)
      document.removeEventListener('DOMContentLoaded', measure)
    },
  }

  const stopIfIdle = () => {
    if (document.readyState === 'loading' || watched.size > 0) return
    recorder.stop()
    if (!recorder.idle) {
      recorder.idle = true
      if (recorder.onIdle) recorder.onIdle()
    }
  }

  const watch = (comment: Comment) => {
    if (PENDING.has(comment.data) && !watched.has(comment)) {
      watched.set(comment, {})
    }
  }

  const discover = (root: Node) => {
    if (root.nodeType === Node.COMMENT_NODE) {
      watch(root as Comment)
      return
    }
    if (
      root.nodeType !== Node.ELEMENT_NODE &&
      root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE
    ) {
      return
    }
    const comments = document.createNodeIterator(root, NodeFilter.SHOW_COMMENT)
    let node = comments.nextNode()
    while (node) {
      watch(node as Comment)
      node = comments.nextNode()
    }
  }

  const measure = () => {
    const measuredAt = performance.now()
    for (const [start, state] of watched) {
      if (!start.isConnected) {
        watched.delete(start)
        continue
      }
      if (start.data === '$?') {
        // Still loading. React marks a boundary `$~` when its content arrives
        // and reveals it in a later task, so its fallback is measured from
        // then on. Once the document has loaded, nothing can complete it.
        if (document.readyState !== 'loading') watched.delete(start)
        continue
      }
      const pending = PENDING.has(start.data)
      const end = closingComment(start)
      if (!end) {
        // The parser can deliver the opening and closing markers in separate
        // chunks. Keep the opening marker until its closing marker can arrive.
        if (!pending || document.readyState !== 'loading') watched.delete(start)
        continue
      }
      if (pending) {
        const fallback = firstRendered(start, end)
        const after = followers(end)
        const box = boxBetween(start, end)
        state.height = box ? box.height : 0
        state.hasFallbackBox = box !== null
        state.followers = after.map((element) => {
          const y = top(element)
          return {
            element,
            offset: box ? y - box.top : 0,
            documentTop: y + window.scrollY,
          }
        })
        state.fallbackElement = fallback ?? undefined
        state.fallback = fallback
          ? describe(fallback)
          : (textBetween(start, end) ?? NO_ELEMENT)
        const parent =
          start.parentElement !== document.body &&
          start.parentElement !== document.documentElement
            ? start.parentElement
            : null
        state.parent = parent ? describe(parent) : undefined
        state.kind = {
          fallback: fallback ? describe(fallback, true) : state.fallback,
        }
        if (parent) state.kind.parent = describe(parent, true)
        continue
      }

      // Revealed, or failed and client rendered. Either way it is done.
      watched.delete(start)
      if (start.data !== '$' || state.height === undefined) continue

      const box = boxBetween(start, end)
      const contentHeight = box ? box.height : 0
      const revealed = firstRendered(start, end)
      const heightChange = contentHeight - state.height
      if (Math.abs(heightChange) <= MIN_PX) continue
      const allowedReason = allowedBy(
        state.fallbackElement,
        start.parentElement
      )

      // Keep the movements that can be associated with this boundary.
      const candidates: Movement[] = []
      let mixedMovement = false
      for (const follower of state.followers ?? []) {
        const { element, offset, documentTop } = follower
        if (!element.isConnected) continue
        const rect = element.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) continue

        const observed = rect.top + window.scrollY - documentTop
        if (Math.abs(observed) <= MIN_PX) continue
        // Without both origins, follower margins are not part of the
        // boundary. Use actual motion in the direction of the height change,
        // bounded by the space the boundary adds or releases.
        const by = Math.round(
          box && state.hasFallbackBox
            ? rect.top - box.top - offset
            : Math.sign(observed) === Math.sign(heightChange)
              ? Math.sign(heightChange) *
                Math.min(Math.abs(observed), Math.abs(heightChange))
              : 0
        )
        if (
          Math.abs(by) <= MIN_PX ||
          Math.sign(by) !== Math.sign(heightChange)
        ) {
          continue
        }
        if (
          Math.sign(by) !== Math.sign(observed) ||
          Math.abs(by) > Math.abs(heightChange) + MIN_PX
        ) {
          // Another change (for example a reveal higher up in the same batch)
          // can send the follower in the opposite direction, and one between
          // the boundary and the follower can move it further than this
          // boundary's height changed. Keep looking for
          // a follower we can attribute; otherwise only report the height change.
          mixedMovement = true
          continue
        }
        candidates.push({ element, by })
      }
      if (candidates.length > 0 || mixedMovement) {
        const reveal: SuspenseReveal = {
          fallback: state.fallback ?? NO_ELEMENT,
          fallbackHeight: Math.round(state.height),
          contentHeight: Math.round(contentHeight),
          allowedReason,
          candidates,
          revealedAt: measuredAt,
          kind: state.kind ?? { fallback: state.fallback ?? NO_ELEMENT },
          marker: start,
        }
        if (state.parent) reveal.parent = state.parent
        if (revealed) {
          reveal.content = describe(revealed)
          reveal.revealed = revealed
        }
        if (state.fallbackElement) reveal.was = state.fallbackElement
        if (recorder.onReveal) recorder.onReveal(reveal)
        else recorder.reveals.push(reveal)
      }
    }
    stopIfIdle()
  }

  // Measure when the document changes (the stream adding nodes, React
  // revealing a boundary) and, while a boundary is pending, on a slow timer for
  // layout that changes without a mutation. Not on animation frames: they do
  // not run in a background tab.
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'characterData') {
        if (record.target.nodeType === Node.COMMENT_NODE) {
          watch(record.target as Comment)
        }
      } else {
        for (const node of record.addedNodes) {
          discover(node)
        }
      }
    }
    measure()
  })
  observer.observe(document, {
    childList: true,
    subtree: true,
    characterData: true,
  })
  const timer = setInterval(() => {
    if (watched.size > 0) measure()
  }, 100)

  document.addEventListener('DOMContentLoaded', measure, { once: true })
  // Discover boundaries from the shell once. Later batches only search the
  // nodes they added or the comments they changed.
  discover(document.documentElement)
  measure()

  return recorder
}
