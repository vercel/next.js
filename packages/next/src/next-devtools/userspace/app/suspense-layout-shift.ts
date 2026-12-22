/**
 * Warns when a streamed Suspense boundary's content has a different height
 * than its fallback and moves the content after it.
 *
 * While its content streams in, React marks a boundary in the document with a
 * `<!--$?-->` comment, the fallback, and a closing `<!--/$-->` comment. While
 * a boundary is pending the height of its fallback and the position of the
 * elements after it are kept. Once React reveals the content they are measured
 * again.
 *
 * The measuring is in `suspense-layout-shift-recorder.ts`. In development the
 * document starts it from an inline script, so a boundary that is revealed
 * before this file has loaded is still measured; this file reads what was
 * recorded and writes the warnings.
 *
 * Only pending boundaries from the initial streamed document are seen. The
 * reveal of a boundary during a client navigation leaves no marker to observe.
 */

import {
  recordSuspenseReveals,
  SUSPENSE_REVEALS_GLOBAL,
  type Movement,
  type SuspenseReveal,
  type SuspenseRevealRecorder,
} from './suspense-layout-shift-recorder'

// How long after a reveal the browser's layout shift entries are waited for.
const SCORE_WAIT_MS = 200
// How long after the last reveal with a fallback already reported the count of
// those reveals is held, so a list that streams row by row is counted once.
const SUMMARY_WAIT_MS = 1000
// How many boundaries with the same fallback and parent are reported in full
// before the rest are counted. Two places can share a fallback; a list has more.
const FULL_REPORTS = 2
// How many boundaries on a page are reported in full before every further one
// is counted. Rows that each have their own `id` share no fallback and parent,
// so without this a long list is a warning and a source lookup per row.
const MAX_FULL_REPORTS = 10
// The `fallback` of a summary that counts boundaries with different fallbacks.
const ANY_FALLBACK = 'any fallback'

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

/** Marks a shift as intended. Read by the recorder. */
const ALLOW_ATTRIBUTE = 'data-nextjs-allow-layout-shift'

const SUSPENSE_COMPONENT = 13
const NOT_A_CALL_SITE =
  /react-stack-top-frame|fakeJSXCallSite|jsxDEV|react_stack_bottom_frame/

type DebugFiber = {
  tag: number
  return: DebugFiber | null
  memoizedProps?: { name?: unknown } | null
  _debugOwner?: {
    name?: string
    type?: { displayName?: string; name?: string }
  } | null
  _debugStack?: { stack?: string } | null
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
    const key =
      node && Object.keys(node).find((name) => name.startsWith('__reactFiber$'))
    fiber = key
      ? ((node as unknown as Record<string, DebugFiber>)[key] ?? null)
      : null
    while (fiber && fiber.tag !== SUSPENSE_COMPONENT) fiber = fiber.return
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

// How long a boundary revealed before hydration is given to hydrate, so that
// its warning can name the component that renders it.
const HYDRATION_WAIT_MS = 1000

/** What `read` returns, asked again for a moment while it returns nothing. */
async function hydrated<T>(read: () => T | null): Promise<T | null> {
  const until = Date.now() + HYDRATION_WAIT_MS
  for (;;) {
    const value = read()
    if (value !== null || Date.now() >= until) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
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
  // The document's inline script has usually started measuring already. A
  // page without it (a test, a document that was not rendered by the dev
  // server) is measured from here on.
  const globals = self as unknown as Record<
    string,
    SuspenseRevealRecorder | undefined
  >
  const recorder = (globals[SUSPENSE_REVEALS_GLOBAL] ??=
    recordSuspenseReveals())
  const { describe } = recorder

  let waiting: {
    shift: SuspenseLayoutShift
    candidates: Movement[]
    revealedAt: number
    revealed?: Element
    was?: Element
    kind: { fallback: string; parent?: string; allowed?: true }
    marker: Comment
    /** Revealed before this file loaded, so possibly before hydration. */
    early?: true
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
  const staysOnThePage = (element: Element) =>
    element.isConnected && !recorder.inPendingFallback(element)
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
    // Buffered: a reveal recorded before this file loaded is matched with the
    // shift the browser recorded for it then.
    shiftObserver.observe({ type: 'layout-shift', buffered: true })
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
        early,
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
        // one that never showed a fallback. A boundary that was revealed
        // before this file loaded may not have hydrated yet: it is asked
        // again for a moment.
        const origin = early
          ? hydrated(() => boundaryOf(marker, content))
          : Promise.resolve(boundaryOf(marker, content))
        // The source line needs the development server; the warning does not
        // wait on it for longer than a second.
        print(
          origin.then(async (found) => {
            const boundarySource = await sourceOf(found?.frame)
            return {
              ...(found ? { boundary: found.boundary } : null),
              ...shift,
              movement: movement && {
                element: describe(movement.element),
                by: movement.by,
              },
              ...(score > 0 ? { score } : null),
              ...(boundarySource ? { boundarySource } : null),
            }
          }),
          { was, content, moved: movement?.element }
        )
      }
      stopIfIdle()
    }, SCORE_WAIT_MS)
  }

  const stopIfIdle = () => {
    // Keep collecting the browser's records for any reveal still being reported.
    if (recorder.idle && reportTimer === undefined) shiftObserver?.disconnect()
  }

  const onReveal = (reveal: SuspenseReveal, early = false) => {
    const { allowedReason, candidates, revealedAt, revealed, was, marker } =
      reveal
    if (allowedReason !== null && !reportAllowed) return
    const allowed =
      allowedReason === null
        ? null
        : {
            allowed: true as const,
            ...(allowedReason ? { allowedReason } : null),
          }
    scheduleReport({
      shift: {
        fallback: reveal.fallback,
        fallbackHeight: reveal.fallbackHeight,
        contentHeight: reveal.contentHeight,
        ...(reveal.parent ? { parent: reveal.parent } : null),
        ...(reveal.content ? { content: reveal.content } : null),
        ...allowed,
      },
      candidates,
      revealedAt,
      ...(revealed ? { revealed } : null),
      ...(was ? { was } : null),
      kind: { ...reveal.kind, ...(allowed ? { allowed: true } : null) },
      marker,
      ...(early ? { early: true } : null),
    })
  }
  // What was revealed before this file loaded, then every reveal as it happens.
  for (const reveal of recorder.reveals.splice(0)) onReveal(reveal, true)
  recorder.onReveal = (reveal) => onReveal(reveal)
  recorder.onIdle = stopIfIdle
  stopIfIdle()

  return () => {
    recorder.stop()
    recorder.onReveal = undefined
    recorder.onIdle = undefined
    if (globals[SUSPENSE_REVEALS_GLOBAL] === recorder) {
      globals[SUSPENSE_REVEALS_GLOBAL] = undefined
    }
    shiftObserver?.disconnect()
    clearTimeout(reportTimer)
    for (const group of counted.values()) clearTimeout(group.timer)
  }
}
