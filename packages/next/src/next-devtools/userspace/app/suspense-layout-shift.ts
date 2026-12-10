/**
 * Warns when a streamed Suspense boundary's content has a different height
 * than its fallback and moves the content after it.
 *
 * While its content streams in, React marks a boundary in the document with a
 * `<!--$?-->` comment, the fallback, and a closing `<!--/$-->` comment. While
 * a boundary is pending we keep the height of its fallback and the position of
 * the elements after it. Once React reveals the content we measure again.
 *
 * A boundary the server could not finish is marked `<!--$!-->` instead, and
 * React renders it in the browser when it hydrates: it takes the markers and
 * the fallback off the page and puts what it rendered before the element or
 * text that followed them, which is the content or, while that is still
 * loading, the fallback again. Such a boundary is then found between the
 * siblings its markers had. Two of them with nothing in between are each
 * other's sibling, and React replaces both, so neither is found or reported.
 *
 * Only boundaries from the initial streamed document are seen. The reveal of
 * a boundary during a client navigation leaves no marker to observe.
 */

// `$?` is a pending boundary. `$~` is one whose content has arrived and is
// queued to be revealed. `$!` is one that React renders in the browser.
const CLIENT_RENDERED = '$!'
const PENDING = new Set(['$?', '$~', CLIENT_RENDERED])
// A smaller change is not worth a warning: subpixel text and borders.
const MIN_PX = 4
// How many elements after a boundary are compared.
const MAX_FOLLOWERS = 12
const NOT_RENDERED = new Set(['SCRIPT', 'TEMPLATE', 'STYLE', 'LINK', 'META'])

// How long after a reveal the browser's layout shift entries are waited for.
const SCORE_WAIT_MS = 200
// How long after the last reveal with a fallback already reported the count of
// those reveals is held, so a list that streams row by row is counted once.
const SUMMARY_WAIT_MS = 1000
// How many boundaries with the same fallback and parent are reported in full
// before the rest are counted. Two places can share a fallback; a list has more.
const FULL_REPORTS = 2
// How long a client-rendered boundary is watched: for React to render it once
// the document has loaded, and from then for its content. One that takes
// longer is not reported.
const CLIENT_RENDER_WAIT_MS = 5000
// How often the fallback of a client-rendered boundary is measured at most.
// Nothing marks its content arriving, so it is measured while it waits.
const CLIENT_MEASURE_MS = 50
// How many boundaries on a page are reported in full before every further one
// is counted. Rows that each have their own `id` share no fallback and parent,
// so without this a long list is a warning and a source lookup per row.
const MAX_FULL_REPORTS = 10
// The `fallback` of a summary that counts boundaries with different fallbacks.
const ANY_FALLBACK = 'any fallback'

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
  /** The fallback and its parent as boundaries are counted together. */
  kind?: { fallback: string; parent?: string }
  /** The fallback itself. React takes it off the page at the reveal. */
  fallbackElement?: Element
  parent?: string
  /**
   * Where a client-rendered boundary is: its nodes are the children of
   * `parent` between `before` and `after`. `first` is the first of them that
   * React rendered when the boundary was last looked at, and the marker itself
   * until React removes it.
   */
  place?: {
    parent: Element
    before: Node | null
    after: Node | null
    first: Node | null
    measuredAt: number
    until: number
  }
}

type Movement = { element: Element; by: number }

// The Layout Instability API is not available in every browser.
type BrowserLayoutShift = PerformanceEntry & {
  value: number
  hadRecentInput: boolean
  sources?: readonly {
    node: Node | null
    previousRect: DOMRectReadOnly
    currentRect: DOMRectReadOnly
  }[]
}

export type SuspenseLayoutShift = {
  /**
   * Where the boundary is written, when React knows: its `name`, or the
   * component that renders it. The fallback is gone by the time of the warning,
   * and a tag and a class rarely say which boundary this was.
   */
  boundary?: string
  /** The file and line that render the boundary, such as `app/page.tsx:24`. */
  boundarySource?: string
  fallback: string
  fallbackHeight: number
  contentHeight: number
  /** The element that holds the boundary, when it is not the body. */
  parent?: string
  /** The first element of the revealed content, which is still on the page. */
  content?: string
  /** The follower and displacement, when the movement can be attributed. */
  movement?: { element: string; by: number }
  /**
   * The layout shift score the browser recorded around the reveal, when it
   * recorded one. A background tab renders no frames and records none.
   */
  score?: number
  /**
   * Set on a summary. The first boundaries with a fallback are reported in
   * full; this is how many more with the same fallback and parent changed
   * height after them, such as the other rows of a list. The heights are then the smallest of them,
   * with the largest in `fallbackHeightMax` and `contentHeightMax`.
   */
  others?: number
  fallbackHeightMax?: number
  contentHeightMax?: number
  /**
   * Set when the shift is one the app allows, with `ALLOW_ATTRIBUTE` on the
   * fallback or on an element around the boundary. These are not warned about;
   * a caller that asks for them gets them with the attribute's value, if any.
   */
  allowed?: true
  allowedReason?: string
}

/**
 * Marks a shift as intended. On the fallback's element it allows that
 * boundary; on an element around boundaries it allows all of them.
 */
const ALLOW_ATTRIBUTE = 'data-nextjs-allow-layout-shift'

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

/** The box of `first` and the siblings after it, up to `end`. */
function boxBetween(first: Node | null, end: Node | null): DOMRect | null {
  const rects: DOMRect[] = []
  const range = document.createRange()
  if (first && first !== end) {
    range.setStartBefore(first)
    if (end) range.setEndBefore(end)
    else range.setEndAfter(first.parentNode?.lastChild ?? first)
  }
  // A boundary with nothing rendered in it has no box, and its rectangle would
  // be at the top left of the viewport.
  if (range.getClientRects().length > 0) {
    rects.push(range.getBoundingClientRect())
  }
  for (let node = first; node && node !== end; node = node.nextSibling) {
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
function followers(end: Node): Element[] {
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

const SUSPENSE_COMPONENT = 13
const NOT_A_CALL_SITE =
  /react-stack-top-frame|fakeJSXCallSite|jsxDEV|react_stack_bottom_frame/

// The fiber React keeps on a node, and the fields read from it here, are React
// implementation details, as are the comments that mark a boundary. Each one
// this module relies on is listed in `suspense-layout-shift.test.ts`, which
// checks it against the React build Next.js ships.
type DebugFiber = {
  tag: number
  return: DebugFiber | null
  memoizedProps?: { name?: unknown } | null
  /** Set while the boundary shows its fallback. */
  memoizedState?: unknown
  _debugOwner?: {
    name?: string
    type?: { displayName?: string; name?: string }
  } | null
  _debugStack?: { stack?: string } | null
}

/** The nearest boundary React rendered a node in. */
function suspenseFiberOf(node: Node | undefined): DebugFiber | null {
  const key =
    node && Object.keys(node).find((name) => name.startsWith('__reactFiber$'))
  let fiber = key
    ? ((node as unknown as Record<string, DebugFiber>)[key] ?? null)
    : null
  while (fiber && fiber.tag !== SUSPENSE_COMPONENT) fiber = fiber.return
  return fiber
}

/**
 * Whether the boundary React rendered these nodes in still shows a fallback.
 * No marker says so for a boundary rendered in the browser. Nodes that React
 * does not know, or none, are taken for content.
 */
function showsFallback(first: Node | null, end: Node | null): boolean {
  for (let node = first; node && node !== end; node = node.nextSibling) {
    const fiber = suspenseFiberOf(node)
    if (fiber) return fiber.memoizedState != null
  }
  return false
}

/**
 * The boundary an element was revealed in, as React's development build records
 * it: the component that renders the `<Suspense>` and the line it does so on.
 * Nothing when the content has not hydrated yet, or outside development.
 */
function boundaryOf(
  ...nodes: (Node | undefined)[]
): { boundary: string; frame?: string } | null {
  let fiber: DebugFiber | null = null
  for (const node of nodes) {
    fiber = suspenseFiberOf(node)
    if (fiber) break
  }
  if (!fiber) return null
  const name = fiber.memoizedProps?.name
  const owner = fiber._debugOwner
  const component =
    owner?.name ?? owner?.type?.displayName ?? owner?.type?.name ?? undefined
  // A route's loading file is a boundary that Next.js renders, and names
  // after the route segment for React DevTools.
  const boundary =
    component === 'LoadingBoundary'
      ? 'the loading file of this route'
      : [
          component && `<${component}>`,
          typeof name === 'string' && name && `"${name}"`,
        ]
          .filter(Boolean)
          .join(' ') || undefined
  if (!boundary) return null
  // The first line that is a frame: some browsers start the stack with the
  // error's message and some do not.
  const frame = fiber._debugStack?.stack
    ?.split('\n')
    .find((line) => parseFrame(line) && !NOT_A_CALL_SITE.test(line))
  return {
    boundary,
    ...(frame && component !== 'LoadingBoundary' ? { frame } : null),
  }
}

/**
 * One line of a stack as a frame: `at name (file:1:2)` or `at file:1:2` for a
 * function with no name, and `name@file:1:2` where the browser writes it so.
 */
function parseFrame(
  line: string
): { methodName: string; file: string; line1: number; column1: number } | null {
  const text = line.trim()
  const match = text.startsWith('at ')
    ? /^at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(text)
    : /^(?:([^@]*)@)?(.+?):(\d+):(\d+)$/.exec(text)
  return match
    ? {
        methodName: match[1] || '<anonymous>',
        file: match[2],
        line1: Number(match[3]),
        column1: Number(match[4]),
      }
    : null
}

/**
 * The file and line a stack frame was written on. The frame names a compiled
 * chunk, so the development server maps it, as it does for the error overlay.
 */
async function sourceOf(
  frame: string | undefined
): Promise<string | undefined> {
  const at = frame ? parseFrame(frame) : null
  if (!at) return undefined
  let file = at.file
  // The server maps a browser chunk by its file in the build output, not by
  // its address, as it does for the frames of an error. A base path or an
  // asset prefix can come before `/_next`.
  const chunk = /^https?:\/\/.*?\/_next(\/static\/.+)$/.exec(file)
  const distDir = process.env.__NEXT_DIST_DIR
  if (chunk && distDir) {
    file = 'file://' + distDir.replace(/\\/g, '/').replace(/\/$/, '') + chunk[1]
  }
  try {
    const response = await fetch('/__nextjs_original-stack-frames', {
      method: 'POST',
      signal: AbortSignal.timeout(1000),
      body: JSON.stringify({
        frames: [
          {
            file,
            methodName: at.methodName,
            arguments: [],
            line1: at.line1,
            column1: at.column1,
          },
        ],
        isServer: file.startsWith('about://React/Server/'),
        isEdgeServer: false,
        isAppDirectory: true,
      }),
    })
    const [mapped] = response.ok ? await response.json() : []
    const original = mapped?.value?.originalStackFrame
    return original?.file && !original.ignored
      ? `${original.file}:${original.line1}`
      : undefined
  } catch {
    return undefined
  }
}

function findBrowserMovement(
  candidates: Movement[],
  revealedAt: number,
  shifts: BrowserLayoutShift[]
): { movement: Movement; entry: BrowserLayoutShift } | undefined {
  // Candidates are ordered nearest the boundary first. Name the nearest one
  // the browser confirms, not the first source the browser lists, which is
  // often a large element further down the page such as a footer.
  for (const candidate of candidates) {
    for (const entry of shifts) {
      if (
        entry.startTime < revealedAt ||
        entry.startTime > revealedAt + SCORE_WAIT_MS
      ) {
        continue
      }
      for (const { node, previousRect, currentRect } of entry.sources ?? []) {
        if (
          !node ||
          previousRect.width <= 0 ||
          previousRect.height <= 0 ||
          currentRect.width <= 0 ||
          currentRect.height <= 0
        ) {
          continue
        }
        const by = Math.round(currentRect.top - previousRect.top)
        // The browser identifies what moved, not why. Only use a source that
        // agrees with the measured movement of this follower. In particular,
        // don't use the total displacement of several reveals.
        if (
          Math.abs(candidate.by - by) <= 1 &&
          candidate.element.contains(node)
        ) {
          const element =
            node.nodeType === Node.ELEMENT_NODE
              ? (node as Element)
              : node.parentElement
          if (element) return { movement: { element, by }, entry }
        }
      }
    }
  }
}

/** A fallback that is only text, such as `fallback="Loading…"`, quoted. */
function textBetween(first: Node | null, end: Node | null): string | null {
  for (let node = first; node && node !== end; node = node.nextSibling) {
    const text =
      node.nodeType === Node.TEXT_NODE ? node.textContent?.trim() : ''
    if (text) {
      return `"${text.length > 24 ? `${text.slice(0, 24)}…` : text}"`
    }
  }
  return null
}

const top = (element: Element) => element.getBoundingClientRect().top

/**
 * `node`, or the first sibling after it that can be an element or a text React
 * rendered: not a marker, or a script of the stream.
 */
function rendered(node: Node | null): Node | null {
  while (
    node &&
    (node.nodeType === Node.COMMENT_NODE ||
      (node.nodeType === Node.ELEMENT_NODE &&
        NOT_RENDERED.has((node as Element).tagName)))
  ) {
    node = node.nextSibling
  }
  return node
}

function firstRendered(first: Node | null, end: Node | null): Element | null {
  for (let node = first; node && node !== end; node = node.nextSibling) {
    if (
      node.nodeType === Node.ELEMENT_NODE &&
      !NOT_RENDERED.has((node as Element).tagName)
    ) {
      return node as Element
    }
  }
  return null
}

const NO_ELEMENT = 'no element'

const DOCS_URL =
  'https://nextjs.org/docs/app/guides/streaming#debug-layout-shifts'

const range = (from: number, to: number | undefined) =>
  to === undefined || to === from ? `${from}px` : `${from}px to ${to}px`

export function formatSuspenseLayoutShift(shift: SuspenseLayoutShift): string {
  const message = [
    shift.boundary
      ? `Suspense layout shift in ${shift.boundary}${shift.boundarySource ? ` (${shift.boundarySource})` : ''}.`
      : 'Suspense layout shift.',
  ]
  if (shift.others !== undefined) {
    const named =
      shift.fallback === ANY_FALLBACK
        ? ''
        : shift.fallback === NO_ELEMENT
          ? ' with an empty fallback'
          : ` with fallback ${shift.fallback}`
    const where = shift.parent ? ` in ${shift.parent}` : ''
    message.push(
      `${shift.others} other ${shift.others === 1 ? 'boundary' : 'boundaries'}${named}${where} also changed height, ${range(shift.fallbackHeight, shift.fallbackHeightMax)} → ${range(shift.contentHeight, shift.contentHeightMax)}.`
    )
    return message.join(' ')
  }
  const { movement } = shift
  const fallback = shift.fallbackHeight === 0 ? '' : ` ${shift.fallback}`
  const parent = shift.parent ? ` in ${shift.parent}` : ''
  const content = shift.content ? `, replaced by ${shift.content}` : ''
  message.push(
    `Fallback${fallback}${parent} ${shift.fallbackHeight}px → ${shift.contentHeight}px${content}.`
  )
  if (movement) {
    const direction = movement.by > 0 ? 'down' : 'up'
    message.push(
      `${movement.element} moved ${Math.abs(movement.by)}px ${direction}.`
    )
  } else {
    message.push('Could not isolate this boundary’s effect on nearby movement.')
  }
  // A score that rounds to zero says nothing.
  if (shift.score && shift.score >= 0.0005) {
    message.push(`Browser shift score ${shift.score.toFixed(3)}.`)
  }
  if (shift.allowed) {
    message.push(
      shift.allowedReason
        ? `Allowed by ${ALLOW_ATTRIBUTE}: ${shift.allowedReason}.`
        : `Allowed by ${ALLOW_ATTRIBUTE}.`
    )
    return message.join(' ')
  }
  message.push('Match fallback and content heights or reserve space.')
  if (!movement) {
    message.push(
      'Inspect candidates with `agent-browser react suspense --json`.'
    )
  }
  message.push(DOCS_URL)
  return message.join(' ')
}

export function watchSuspenseLayoutShifts(
  /**
   * `nodes` are the fallback as it was, the revealed content and what moved,
   * each after a label. A console shows them as nodes: the fallback can be
   * read but is no longer on the page, the other two can be found in it.
   */
  report: (shift: SuspenseLayoutShift, nodes?: unknown[]) => void = (
    shift,
    nodes = []
  ) => console.warn(formatSuspenseLayoutShift(shift), ...nodes),
  /**
   * Also report the shifts the app allows, marked `allowed`. They are left
   * out by default, as early as possible: an allowed shift costs one lookup.
   */
  reportAllowed = false
): () => void {
  const watched = new Map<Comment, Watched>()

  let waiting: {
    shift: SuspenseLayoutShift
    candidates: Movement[]
    revealedAt: number
    revealed?: Element
    was?: Element
    kind: { fallback: string; parent?: string; allowed?: true }
    marker: Comment
  }[] = []
  // The browser's record of what visibly moved. Keep it only while reports
  // are waiting to be sent, so unrelated layout shifts do not accumulate.
  const shifts: BrowserLayoutShift[] = []
  let reportTimer: ReturnType<typeof setTimeout> | undefined
  // A warning can wait on its source line. Each is printed after the ones
  // that were ready before it, so they keep the order of the page.
  let printed: Promise<unknown> = Promise.resolve()
  const print = (
    shift: SuspenseLayoutShift | Promise<SuspenseLayoutShift>,
    nodes: { was?: Element; content?: Element; moved?: Element } = {}
  ) => {
    printed = printed
      .then(async () => {
        const { was, content, moved } = nodes
        report(await shift, [
          ...(was ? ['\nFallback (no longer on the page):', was] : []),
          ...(content && staysOnThePage(content)
            ? ['\nContent:', content]
            : []),
          ...(moved && staysOnThePage(moved) ? ['\nMoved:', moved] : []),
        ])
      })
      // A reporter that throws must not stop the warnings after it. Its error
      // is thrown again outside the chain, so it is still seen.
      .catch((error) => {
        setTimeout(() => {
          throw error
        })
      })
  }
  // An element is passed to the console so that it can be found in the page.
  // One that is gone cannot be, and neither can the fallback of a boundary
  // that is still loading: what moved is often the next boundary's fallback,
  // which its content replaces a moment later.
  const staysOnThePage = (element: Element) => {
    if (!element.isConnected) return false
    for (const start of watched.keys()) {
      const end = closingComment(start)
      if (
        end &&
        start.compareDocumentPosition(element) &
          Node.DOCUMENT_POSITION_FOLLOWING &&
        end.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING
      ) {
        return false
      }
    }
    return true
  }
  let shiftObserver: PerformanceObserver | undefined
  // Not every browser reports layout shifts, and one that does not logs a warning of its own
  // when asked to observe them. The warning then has no score.
  if (
    typeof PerformanceObserver !== 'undefined' &&
    PerformanceObserver.supportedEntryTypes?.includes('layout-shift')
  ) {
    shiftObserver = new PerformanceObserver((list) => {
      if (waiting.length > 0) {
        shifts.push(...(list.getEntries() as BrowserLayoutShift[]))
      }
    })
    shiftObserver.observe({ type: 'layout-shift' })
  }

  // The first boundaries with a given fallback and parent are reported in full.
  // The rows of a list share both, so the ones after them are counted and reported
  // together once no more have been revealed for a moment.
  const counted = new Map<
    string,
    {
      full: number
      others: number
      fallbackHeight: [number, number]
      contentHeight: [number, number]
      timer?: ReturnType<typeof setTimeout>
    }
  >()
  let fullReports = 0
  const count = (
    { fallbackHeight, contentHeight }: SuspenseLayoutShift,
    kind: { fallback: string; parent?: string; allowed?: true }
  ) => {
    // The same fallback somewhere else on the page is another place to fix.
    const suffix = kind.allowed ? ' allowed' : ''
    const own = groupOf(`${kind.fallback} ${kind.parent ?? ''}${suffix}`)
    if (own.full < FULL_REPORTS && fullReports < MAX_FULL_REPORTS) {
      own.full++
      fullReports++
      return false
    }
    // Past the page's limit, a boundary that would have been reported in full
    // is counted with every other such boundary, whatever its fallback.
    const shared = own.full >= FULL_REPORTS
    const group = shared ? own : groupOf(`*${suffix}`)
    const { fallback, parent, allowed } = shared
      ? kind
      : { ...kind, fallback: ANY_FALLBACK, parent: undefined }
    group.others++
    group.fallbackHeight = [
      Math.min(group.fallbackHeight[0], fallbackHeight),
      Math.max(group.fallbackHeight[1], fallbackHeight),
    ]
    group.contentHeight = [
      Math.min(group.contentHeight[0], contentHeight),
      Math.max(group.contentHeight[1], contentHeight),
    ]
    clearTimeout(group.timer)
    group.timer = setTimeout(() => {
      print({
        fallback,
        ...(parent ? { parent } : null),
        ...(allowed ? { allowed } : null),
        others: group.others,
        fallbackHeight: group.fallbackHeight[0],
        fallbackHeightMax: group.fallbackHeight[1],
        contentHeight: group.contentHeight[0],
        contentHeightMax: group.contentHeight[1],
      })
      group.others = 0
      group.fallbackHeight = [Infinity, -Infinity]
      group.contentHeight = [Infinity, -Infinity]
      group.timer = undefined
    }, SUMMARY_WAIT_MS)
    return true
  }
  const groupOf = (key: string) => {
    let group = counted.get(key)
    if (!group) {
      group = {
        full: 0,
        others: 0,
        fallbackHeight: [Infinity, -Infinity],
        contentHeight: [Infinity, -Infinity],
      }
      counted.set(key, group)
    }
    return group
  }

  // The browser reports a shift after the frame that shows it, so a warning
  // waits a moment for its score.
  const scheduleReport = (reveal: (typeof waiting)[number]) => {
    waiting.push(reveal)
    if (reportTimer !== undefined) return
    reportTimer = setTimeout(() => {
      const revealed = waiting
      const browserShifts = shifts.splice(0)
      waiting = []
      reportTimer = undefined
      // React can reveal several boundaries in one frame, and the browser
      // records that frame as one entry with one score. Only a reveal that
      // was reported alone can be given the score of its entry.
      const alone = revealed.length === 1
      for (const {
        shift,
        candidates,
        revealedAt,
        revealed: content,
        was,
        kind,
        marker,
      } of revealed) {
        if (count(shift, kind)) continue
        const browser = findBrowserMovement(
          candidates,
          revealedAt,
          browserShifts
        )
        const movement = browser?.movement ?? candidates[0]
        const score =
          alone && browser && !browser.entry.hadRecentInput
            ? browser.entry.value
            : 0
        // React knows the boundary by its own marker once it has hydrated.
        // The content is asked second: its nearest boundary can be a nested
        // one that never showed a fallback.
        const origin = boundaryOf(marker, content)
        const full: SuspenseLayoutShift = {
          ...(origin ? { boundary: origin.boundary } : null),
          ...shift,
          movement: movement && {
            element: describe(movement.element),
            by: movement.by,
          },
          ...(score > 0 ? { score } : null),
        }
        // The source line needs the development server; the warning does not
        // wait on it for longer than a second.
        print(
          sourceOf(origin?.frame).then((boundarySource) =>
            boundarySource ? { ...full, boundarySource } : full
          ),
          { was, content, moved: movement?.element }
        )
      }
      stopIfIdle()
    }, SCORE_WAIT_MS)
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
    for (let node; (node = comments.nextNode()); ) {
      watch(node as Comment)
    }
  }

  const measure = () => {
    const measuredAt = performance.now()
    for (const [start, state] of watched) {
      const { place } = state
      // The boundary's nodes: `first` and the siblings after it, up to `end`.
      let first = start.nextSibling
      let end: Node | null = null
      let pending = PENDING.has(start.data)
      if (!start.isConnected) {
        // React has rendered a client-rendered boundary in the browser. What
        // it rendered can only be told from the rest of the parent while the
        // siblings the markers had are still there.
        if (
          !place ||
          !place.parent.isConnected ||
          (place.before && place.before.parentNode !== place.parent) ||
          (place.after && place.after.parentNode !== place.parent)
        ) {
          watched.delete(start)
          continue
        }
        first = place.before
          ? place.before.nextSibling
          : place.parent.firstChild
        end = place.after
        // The fallback that was measured is still there, or other nodes have
        // replaced it: the content, or a fallback React rendered, whose
        // content is waited for in turn.
        const head = rendered(first)
        const now = head === end ? null : head
        pending = now === place.first || place.first?.isConnected === true
        if (!pending) {
          place.first = now
          place.measuredAt = -Infinity
          // A fallback that renders nothing leaves no node to ask React
          // about. Nothing in place of nothing is taken for one.
          if (showsFallback(first, end) || (now === null && !state.height)) {
            place.until = measuredAt + CLIENT_RENDER_WAIT_MS
          } else {
            watched.delete(start)
          }
        }
      } else if (start.data === '$?') {
        // Still loading. React marks a boundary `$~` when its content arrives
        // and reveals it in a later task, so its fallback is measured from
        // then on. Once the document has loaded, nothing can complete it.
        if (document.readyState !== 'loading') watched.delete(start)
        continue
      } else {
        end = closingComment(start)
      }
      if (start.isConnected && !end) {
        // The parser can deliver the opening and closing markers in separate
        // chunks. Keep the opening marker until its closing marker can arrive.
        if (!pending || document.readyState !== 'loading') watched.delete(start)
        continue
      }
      if (start.data === CLIENT_RENDERED && end && start.parentElement) {
        // React reveals a boundary by moving its content into place, the
        // markers of the boundaries inside it included. One that was measured
        // before that is measured again.
        const moved = place?.parent !== start.parentElement
        state.place = {
          parent: start.parentElement,
          before: start.previousSibling,
          // The closing marker of a boundary around this one can follow, and
          // React puts what it renders after that.
          after: rendered(end.nextSibling),
          first: start,
          measuredAt: !place || moved ? -Infinity : place.measuredAt,
          until:
            !place || document.readyState === 'loading'
              ? measuredAt + CLIENT_RENDER_WAIT_MS
              : place.until,
        }
      }
      if (pending) {
        if (state.place) {
          if (measuredAt > state.place.until) {
            watched.delete(start)
            continue
          }
          if (measuredAt - state.place.measuredAt < CLIENT_MEASURE_MS) continue
          state.place.measuredAt = measuredAt
        }
        const fallback = firstRendered(first, end)
        // Once the markers are gone, the elements that were after them are
        // still the ones after the boundary.
        const after =
          end && start.isConnected
            ? followers(end)
            : (state.followers ?? []).map(({ element }) => element)
        const box = boxBetween(first, end)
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
          : (textBetween(first, end) ?? NO_ELEMENT)
        const holder = state.place?.parent ?? start.parentElement
        const parent =
          holder !== document.body && holder !== document.documentElement
            ? holder
            : null
        state.parent = parent ? describe(parent) : undefined
        state.kind = {
          fallback: fallback ? describe(fallback, true) : state.fallback,
          ...(parent ? { parent: describe(parent, true) } : null),
        }
        continue
      }

      if (start.isConnected) {
        // Revealed, so it is done.
        watched.delete(start)
        if (start.data !== '$') continue
      }
      if (state.height === undefined) continue

      const box = boxBetween(first, end)
      const contentHeight = box ? box.height : 0
      const revealed = firstRendered(first, end)
      const heightChange = contentHeight - state.height
      if (Math.abs(heightChange) <= MIN_PX) continue
      const allowedReason = allowedBy(
        state.fallbackElement,
        state.place?.parent ?? start.parentElement
      )
      if (allowedReason !== null && !reportAllowed) continue
      const allowed =
        allowedReason === null
          ? null
          : {
              allowed: true as const,
              ...(allowedReason ? { allowedReason } : null),
            }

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
        scheduleReport({
          shift: {
            fallback: state.fallback ?? NO_ELEMENT,
            fallbackHeight: Math.round(state.height),
            contentHeight: Math.round(contentHeight),
            ...(state.parent ? { parent: state.parent } : null),
            ...(revealed ? { content: describe(revealed) } : null),
            ...allowed,
          },
          candidates,
          revealedAt: measuredAt,
          ...(revealed ? { revealed } : null),
          ...(state.fallbackElement ? { was: state.fallbackElement } : null),
          kind: {
            ...(state.kind ?? { fallback: state.fallback ?? NO_ELEMENT }),
            ...(allowed ? { allowed: true } : null),
          },
          marker: start,
        })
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

  const stopMeasuring = () => {
    observer.disconnect()
    clearInterval(timer)
    document.removeEventListener('DOMContentLoaded', measure)
  }

  const stopIfIdle = () => {
    if (document.readyState === 'loading' || watched.size > 0) return
    stopMeasuring()
    // Keep collecting the browser's records for any reveal still being reported.
    if (reportTimer === undefined) shiftObserver?.disconnect()
  }

  document.addEventListener('DOMContentLoaded', measure, { once: true })
  // Discover boundaries from the shell once. Later batches only search the
  // nodes they added or the comments they changed.
  discover(document.documentElement)
  measure()

  return () => {
    stopMeasuring()
    shiftObserver?.disconnect()
    clearTimeout(reportTimer)
    for (const group of counted.values()) clearTimeout(group.timer)
  }
}
