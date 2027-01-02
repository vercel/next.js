import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Browser } from './next-check-browser'
import { ownFrames, type Frame } from './next-check-source'

type Change = {
  /** What changed: a `<Suspense>` boundary by its component, or an element. */
  element: string
  /** Where the boundary is in the code, as `file:line`. */
  source?: string
  /** What a boundary showed first, and what came in its place. */
  fallback?: string
  content?: string
  side: 'height' | 'width'
  /** Its size when the page was first shown. `null`: it was not there. */
  from: number | null
  to: number
}

export type Moved = {
  /** The width of the window it moved in. */
  width: number
  /** What changed size. Empty when nothing was found that accounts for it. */
  causes: Change[]
  /**
   * What moved, topmost first. Negative is up or left. With `back`, it is where
   * it was again, and this is how far away it had been.
   */
  elements: { element: string; down: number; right: number; back?: true }[]
}

type RecordedChange = Omit<Change, 'source'> & { stack?: Frame[] }
type Shift = Moved['elements'][0] & { top: number; causes: RecordedChange[] }

/** A phone and a laptop: what lines up in one often does not in the other. */
export const LAYOUT_WIDTHS = [390, 1280]

/** How many of the elements that one change moved are named. */
const ELEMENTS_SHOWN = 3

/**
 * Loads a page and reports what moved after it was first shown.
 *
 * On a dev server with fast data the content often arrives before the first
 * paint, so a plain load shows no movement that a visitor would see. With
 * Cache Components the load is held at what is prerendered, and then released.
 *
 * `settled` is false when the page was still changing when this stopped looking,
 * or what was held back never came: what moves after that is not in the result.
 *
 * `failed` is true when what loaded is an error in place of the page.
 *
 * `emptyShell` is true when nothing of a held page was on screen until its data
 * came, and no layout or page of it allows that with `instant = false`.
 */
export async function checkLayout(
  browser: Browser,
  url: URL,
  width: number,
  hold: boolean,
  distDir: string
): Promise<{
  moved: Moved[]
  settled: boolean
  failed: boolean
  emptyShell?: boolean
}> {
  const page = await browser.openPage({
    width,
    height: width < 768 ? 844 : 800,
  })
  try {
    await page.addScript(`(${trackMovement})()`)
    if (hold) await page.hold(url.hostname)
    await page.navigate(url)
    let settled = await page.settled()
    // A page with nothing prerendered has nothing to be held at: the dev server
    // answers with an error. Without the hold, it loads as it does for a visitor.
    const failure = hold && (await page.failed())
    const unheld = failure === 'answered'
    if (failure) {
      hold = false
      await page.release()
      await page.navigate(url)
      settled = await page.settled()
    }
    if (await page.failed()) return { moved: [], settled, failed: true }
    const shows = () =>
      page.evaluate<boolean>(
        `location.origin === ${JSON.stringify(url.origin)} && window.__nextCheckLayout.shows()`
      )
    const blank = unheld || (hold && !(await shows()))
    if (hold) {
      await page.evaluate('window.__nextCheckLayout.hold()')
      await page.release()
      // Undefined where the visitor was sent on to another page.
      settled = await page.settled(
        undefined,
        'window.__nextCheckLayout?.waiting()'
      )
    }
    // Movement is only recorded for what is drawn.
    settled &&= await page.evaluate<boolean>(
      `performance.getEntriesByType('paint').length > 0 || !document.body?.innerText`
    )
    // A page can send its visitor on to another origin. What moves there is not
    // this application's, and its files are not looked up.
    const shifts = await page.evaluate<Shift[]>(
      `location.origin === ${JSON.stringify(url.origin)} ? window.__nextCheckLayout.moved() : []`
    )
    const moved = await Promise.all(
      group(shifts).map(async ({ causes, elements }) => ({
        width,
        causes: await Promise.all(
          causes.map(async ({ stack, ...cause }) => {
            const source = await sourceOf(stack ?? [], url, distDir)
            return { ...cause, ...(source && { source }) }
          })
        ),
        elements,
      }))
    )
    const failed = !!(await page.failed())
    const emptyShell =
      blank &&
      !failed &&
      (await shows()) &&
      (await page.evaluate<boolean>(
        `new URL(location.href).pathname.replace(/(.)\\/$/, '$1') === ${JSON.stringify(url.pathname.replace(/(.)\/$/, '$1'))} && window.__nextCheckLayout.expectsShell()`
      ))
    return { moved, settled, failed, ...(emptyShell && { emptyShell }) }
  } finally {
    // A page that is already gone needs no closing.
    await page.dispose().catch(() => {})
  }
}

/** One entry for everything that the same change moved. */
function group(shifts: Shift[]) {
  const groups = new Map<string, Shift[]>()
  for (const shift of shifts) {
    const key = JSON.stringify(shift.causes)
    groups.set(key, [...(groups.get(key) ?? []), shift])
  }
  const found = [...groups.values()].map((moved) => ({
    causes: moved[0].causes,
    elements: moved.sort((a, b) => a.top - b.top),
  }))
  // What arrived together with an element looks like what moved it. When it was
  // moved as far itself, what moved it moved the element too.
  for (const one of [...found]) {
    const root = found.find(
      (other) =>
        other !== one &&
        other.causes.length > 0 &&
        one.causes.length > 0 &&
        one.causes.every(({ element, content }) =>
          other.elements.some(
            (moved) =>
              content === undefined &&
              moved.element === element &&
              one.elements.every(
                ({ down, right }) =>
                  down === moved.down && right === moved.right
              )
          )
        )
    )
    if (!root) continue
    root.elements.push(...one.elements)
    root.elements.sort((a, b) => a.top - b.top)
    found.splice(found.indexOf(one), 1)
  }
  return found.map(({ causes, elements }) => ({
    causes,
    elements: elements.map(({ element, down, right, back }) => ({
      element,
      down,
      right,
      ...(back && { back }),
    })),
  }))
}

/** The line a boundary was written on. */
async function sourceOf(
  stack: Frame[],
  devServerUrl: URL,
  distDir: string
): Promise<string | undefined> {
  for (const frame of stack) {
    const isServer = frame.file.startsWith('about://React/Server/')
    // The server maps a browser chunk by its file in the build output, not by
    // its address. A base path can come before `/_next`.
    const chunk = /^https?:\/\/.*?\/_next(\/static\/[^?]+)/.exec(frame.file)
    const file = chunk
      ? pathToFileURL(path.join(distDir, decodeURI(chunk[1]))).href
      : frame.file
    const [own] = await ownFrames([{ ...frame, file }], devServerUrl, isServer)
    if (own) return `${own.file}:${own.line}`
  }
  return undefined
}

const distance = (value: number, positive: string, negative: string) =>
  value === 0
    ? undefined
    : `${Math.abs(value)} px ${value > 0 ? positive : negative}`

const inPixels = (value: number, side: Change['side']) =>
  `${value} px ${side === 'height' ? 'high' : 'wide'}`

function describeChange({ fallback, content, side, from, to }: Change): string {
  if (content === undefined) {
    return from === null
      ? `it was not there at first, and is ${inPixels(to, side)}`
      : `it went from ${from} to ${inPixels(to, side)}`
  }
  const arrived =
    to === 0
      ? 'the content is empty'
      : `the content ${content} is ${inPixels(to, side)}`
  if (fallback === undefined || from === null)
    return `the fallback takes no space, ${arrived}`
  return from === to
    ? `the fallback ${fallback} and the content ${content} are both ${inPixels(to, side)}, so their margins or what is inside them differ`
    : `the fallback ${fallback} is ${inPixels(from, side)}, ${arrived}`
}

/**
 * What changed size, and at each width of the window by how much and what that
 * moved.
 */
export function describeMoved(
  moved: Moved[]
): { cause: string; lines: string[] }[] {
  const causes = new Map<string, Map<string, number[]>>()
  for (const { width, causes: changes, elements } of moved) {
    const cause = changes
      .map(({ element, source }) => element + (source ? ` (${source})` : ''))
      .join(' and ')
    const shown = elements
      .slice(0, ELEMENTS_SHOWN)
      .map(
        ({ element, down, right, back }) =>
          `${element} ${[distance(down, 'down', 'up'), distance(right, 'right', 'left')].filter(Boolean).join(' and ')}${back ? ' and back' : ''}`
      )
    const rest = elements.length - shown.length
    const line = [
      changes
        .map((change) =>
          changes.length > 1
            ? `${change.element}: ${describeChange(change)}`
            : describeChange(change)
        )
        .join('; '),
      `${changes.length > 0 ? 'Moves' : 'These move:'} ${shown.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`,
    ]
      .filter(Boolean)
      .join('. ')
    const lines = causes.get(cause) ?? new Map<string, number[]>()
    lines.set(line, [...(lines.get(line) ?? []), width])
    causes.set(cause, lines)
  }
  return [...causes].map(([cause, lines]) => ({
    cause: cause || 'What pushed these was not found',
    lines: [...lines].map(
      ([line, widths]) => `At ${widths.join(' and ')} px wide: ${line}.`
    ),
  }))
}

/** Runs in the page, before its own scripts. */
function trackMovement() {
  type Entry = PerformanceEntry & {
    sources: {
      node: Node | null
      previousRect: DOMRectReadOnly
      currentRect: DOMRectReadOnly
    }[]
  }
  type Side = 'height' | 'width'
  type Size = Record<Side, number>
  type Place = Size & { x: number; y: number }
  // What React keeps on a fiber in development.
  type Fiber = {
    tag: number
    child: Fiber | null
    sibling: Fiber | null
    return: Fiber | null
    alternate: Fiber | null
    memoizedState: { dehydrated?: unknown } | null
    memoizedProps: any
    stateNode: any
    _debugOwner?: any
    _debugStack?: { stack?: string } | null
  }
  type Boundary = {
    fiber: Fiber
    element: string
    stack: Frame[]
    parent: Element
    /** Which of the boundaries directly in `parent` it is. */
    index: number
    fallback: { name?: string; size: Size; marks: Mark[] }
  }
  /** A text, link or button, to find again in what replaces it. */
  type Mark = {
    key: string
    control: boolean
    element: Element
    /** In the document. */
    box: { left: number; top: number; right: number; bottom: number }
    inView: boolean
  }
  type Found = {
    element: string
    top: number
    down: number
    right: number
    back?: true
    causes: RecordedChange[]
  }
  const SUSPENSE = 13
  const HOST = 5
  const HOST_TEXT = 6

  const moved = new Map<Element, Found>()
  /** The furthest each was from where it started. */
  const furthest = new Map<Element, { down: number; right: number }>()
  let sizes = new WeakMap<Element, Place>()
  // What had not arrived when the page was held. `undefined`: it was not.
  let boundaries: Boundary[] | undefined

  // The sizes everything has now, to tell afterwards what changed.
  function remember() {
    sizes = new WeakMap()
    for (const element of document.querySelectorAll('body *')) {
      const { width, height, x, y } = element.getBoundingClientRect()
      sizes.set(element, { width, height, x, y })
    }
  }

  const fiberOf = (element: Element) =>
    (element as unknown as Record<string, Fiber | undefined>)[
      Object.keys(element).find((key) => key.startsWith('__reactFiber$')) ?? ''
    ]
  const ownerOf = (fiber: Fiber | undefined): string | undefined => {
    const owner = fiber?._debugOwner
    return owner?.name ?? owner?.type?.displayName ?? owner?.type?.name
  }

  function name(element: Element, withOwner = true) {
    const text = (
      element.getAttribute('aria-label') ??
      (element as HTMLElement).innerText ??
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
    // The component that rendered it, which React keeps in development.
    const component = withOwner && ownerOf(fiberOf(element))
    return (
      `<${element.localName}${element.id && `#${element.id}`}>` +
      (text && ` "${text.length > 30 ? text.slice(0, 29) + '…' : text}"`) +
      (component ? ` in ${component}` : '')
    )
  }

  /** The outermost elements and texts that `fiber` and its siblings render. */
  function nodesOf(fiber: Fiber | null): Node[] {
    const nodes: Node[] = []
    for (let each = fiber; each; each = each.sibling) {
      if (each.tag === HOST || each.tag === HOST_TEXT)
        nodes.push(each.stateNode)
      else nodes.push(...nodesOf(each.child))
    }
    return nodes
  }

  /** The space that nodes take together, without what takes none. */
  function sizeOf(nodes: Node[]): Size {
    const rects = nodes.flatMap((node): DOMRect[] => {
      if (node instanceof Element) {
        const { position, display } = getComputedStyle(node)
        if (position === 'absolute' || position === 'fixed') return []
        if (display === 'contents')
          return [...node.children].map((each) => each.getBoundingClientRect())
        return [node.getBoundingClientRect()]
      }
      const range = document.createRange()
      range.selectNodeContents(node)
      return [range.getBoundingClientRect()]
    })
    const shown = rects.filter(({ width, height }) => width > 0 || height > 0)
    if (shown.length === 0) return { width: 0, height: 0 }
    return {
      width:
        Math.max(...shown.map(({ right }) => right)) -
        Math.min(...shown.map(({ left }) => left)),
      height:
        Math.max(...shown.map(({ bottom }) => bottom)) -
        Math.min(...shown.map(({ top }) => top)),
    }
  }

  const describe = (nodes: Node[]) => {
    const element = nodes.find((node) => node instanceof Element)
    if (element) return name(element, false)
    const text = nodes
      .map((node) => node.textContent)
      .join('')
      .trim()
    return text ? `"${text.slice(0, 30)}"` : undefined
  }

  /** The lines of a stack that can be where the boundary was written. */
  function framesOf(stack: string | undefined): Frame[] {
    return (stack ?? '').split('\n').flatMap((line) => {
      const match = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line)
      if (
        !match ||
        /react[-_]stack|fakeJSXCallSite|jsxDEV|node_modules/.test(line)
      )
        return []
      return {
        methodName: match[1] ?? '<anonymous>',
        file: match[2],
        line1: Number(match[3]),
        column1: Number(match[4]),
      }
    })
  }

  function rootFiber(): Fiber | null {
    const key = Object.keys(document).find((each) =>
      each.startsWith('__reactContainer$')
    )
    return key
      ? (document as unknown as Record<string, { stateNode: any }>)[key]
          .stateNode.current
      : null
  }

  /** Called when only what is prerendered is there. */
  function hold() {
    remember()
    const pending: Boundary[] = []
    const visit = (fiber: Fiber | null) => {
      for (let each = fiber; each; each = each.sibling) {
        if (each.tag === SUSPENSE && each.memoizedState) {
          let host = each.return
          while (host && host.tag !== HOST) host = host.return
          const nodes = nodesOf(each.child?.sibling?.child ?? null)
          const owner = ownerOf(each)
          const label = each.memoizedProps?.name
          // Not hydrated yet: React does not know what is on screen for it.
          if (host && !each.memoizedState.dehydrated) {
            pending.push({
              fiber: each,
              // A `loading` file is a boundary that Next.js renders.
              element:
                owner === 'LoadingBoundary'
                  ? 'The loading file of a route segment'
                  : `<Suspense${typeof label === 'string' ? ` name="${label}"` : ''}>${owner ? ` in ${owner}` : ''}`,
              stack:
                owner === 'LoadingBoundary'
                  ? []
                  : framesOf(each._debugStack?.stack).slice(0, 3),
              parent: host.stateNode,
              index: boundariesIn(host.stateNode).indexOf(each),
              fallback: {
                name: describe(nodes),
                size: sizeOf(nodes),
                marks: marksIn(nodes),
              },
            })
          }
          // What is inside is not there yet.
          continue
        }
        visit(each.child)
      }
    }
    visit(rootFiber())
    boundaries = pending
  }

  /** The texts, links and buttons in `nodes`, and where they are. */
  function marksIn(nodes: Node[]): Mark[] {
    const marks: Mark[] = []
    const clean = (text: string | null) =>
      (text ?? '').replace(/\s+/g, ' ').trim()
    const add = (
      key: string,
      control: boolean,
      element: Element,
      rect: DOMRect
    ) => {
      if (rect.width <= 1 || rect.height <= 1) return
      if (getComputedStyle(element).visibility === 'hidden') return
      marks.push({
        key,
        control,
        element,
        box: {
          left: rect.left + scrollX,
          top: rect.top + scrollY,
          right: rect.right + scrollX,
          bottom: rect.bottom + scrollY,
        },
        inView:
          rect.bottom > 0 &&
          rect.right > 0 &&
          rect.top < innerHeight &&
          rect.left < innerWidth,
      })
    }
    const CONTROL = 'a[href], button, [role="button"]'
    const visit = (node: Node) => {
      if (node instanceof Element) {
        if (node.matches('script, style, noscript, template, svg')) return
        if (node.matches(CONTROL)) {
          const href = node.getAttribute('href')
          // "Cart" and "Cart (2)" are the same button.
          const words = clean(
            (node as HTMLElement).innerText || node.getAttribute('aria-label')
          )
            .toLowerCase()
            .match(/^[^\d([:·|]*/)?.[0]
            .trim()
          if (href)
            add(`link ${href}`, true, node, node.getBoundingClientRect())
          else if (words && /\p{L}/u.test(words))
            add(`button ${words}`, true, node, node.getBoundingClientRect())
          return
        }
        node.childNodes.forEach(visit)
      } else if (node instanceof Text && node.parentElement) {
        const text = clean(node.data)
        // Numbers, times and prices say little about being the same thing.
        if (text.length < 3 || !/\p{L}/u.test(text)) return
        const range = document.createRange()
        range.selectNodeContents(node)
        add(
          `text ${text}`,
          false,
          node.parentElement,
          range.getBoundingClientRect()
        )
      }
    }
    nodes.forEach(visit)
    return marks
  }

  /**
   * What a fallback showed and its content shows elsewhere. The browser
   * reports no shift for a node that was replaced.
   */
  function swapped(native: (Found & { node: Element })[]): Found[] {
    const unique = (marks: Mark[]) => {
      const byKey = new Map<string, Mark | null>()
      for (const mark of marks)
        byKey.set(mark.key, byKey.has(mark.key) ? null : mark)
      return byKey
    }
    // Growing to one side is not moving: both edges have to go the same way.
    const shift = (start: number, end: number) =>
      start * end <= 0
        ? 0
        : Math.round(Math.abs(start) < Math.abs(end) ? start : end)
    return (boundaries ?? []).flatMap((boundary) => {
      const nodes = contentOf(boundary)
      if (boundary.fallback.marks.length === 0 || nodes.length === 0) return []
      const after = unique(marksIn(nodes))
      const found: (Found & { far: number })[] = []
      for (const [key, was] of unique(boundary.fallback.marks)) {
        const now = after.get(key)
        if (!was || !now || !(was.inView || now.inView)) continue
        const limit = now.control ? 8 : 16
        let down = shift(
          now.box.top - was.box.top,
          now.box.bottom - was.box.bottom
        )
        let right = shift(
          now.box.left - was.box.left,
          now.box.right - was.box.right
        )
        if (Math.abs(down) <= limit) down = 0
        if (Math.abs(right) <= limit) right = 0
        if (down === 0 && right === 0) continue
        const covered = native.some(
          (each) =>
            each.node.contains(now.element) ||
            (Math.abs(each.down - down) <= 2 &&
              Math.abs(each.right - right) <= 2)
        )
        if (covered) continue
        found.push({
          element: name(now.element),
          top: 0,
          down,
          right,
          causes: [],
          far: Math.max(Math.abs(down), Math.abs(right)),
        })
      }
      if (found.length === 0) return []
      // The largest first. `group` keeps that order.
      found.sort((a, b) => b.far - a.far)
      const side: Side = found[0].down !== 0 ? 'height' : 'width'
      const from = Math.round(boundary.fallback.size[side])
      const cause: RecordedChange = {
        element: boundary.element,
        stack: boundary.stack,
        fallback: from > 0 ? boundary.fallback.name : undefined,
        content: describe(nodes) ?? 'nothing',
        side,
        from: from > 0 ? from : null,
        to: Math.round(sizeOf(nodes)[side]),
      }
      return found.map(({ far: _, ...each }, rank) => ({
        ...each,
        top: rank,
        causes: [cause],
      }))
    })
  }

  /** The boundaries directly in an element, in the tree that is on screen. */
  function boundariesIn(parent: Element): Fiber[] {
    const find = (from: Fiber | null): Fiber | undefined => {
      for (let each = from; each; each = each.sibling) {
        if (each.stateNode === parent) return each
        const inside = find(each.child)
        if (inside) return inside
      }
      return undefined
    }
    const found: Fiber[] = []
    const collect = (from: Fiber | null) => {
      for (let each = from; each; each = each.sibling) {
        if (each.tag === SUSPENSE) found.push(each)
        else if (each.tag !== HOST) collect(each.child)
      }
    }
    collect(find(rootFiber())?.child ?? null)
    return found
  }

  /** The fiber that a boundary has now. */
  function current({ fiber, index, parent }: Boundary): Fiber | undefined {
    const now = boundariesIn(parent)
    // The response can replace a boundary with one in the same place.
    return (
      now.find((each) => each === fiber || each === fiber.alternate) ??
      now[index]
    )
  }

  /** What came in the place of a fallback, now. */
  function contentOf(recorded: Boundary): Node[] {
    const boundary = current(recorded)
    return boundary && !boundary.memoizedState ? nodesOf(boundary.child) : []
  }

  /** Whether something that was held back is still not there. */
  function waiting() {
    return (boundaries ?? []).some((boundary) =>
      Boolean(current(boundary)?.memoizedState)
    )
  }

  const isIn = (element: Element, nodes: Node[]) =>
    nodes.some((node) => node === element || node.contains(element))

  // What is new or has another size next to `element`, going outwards: first
  // what is laid out before it, then what shares a row or is centered with it.
  function causesOf(element: Element, by: number, side: Side) {
    const change = (each: Element) => {
      const now = each.getBoundingClientRect()[side]
      return { now, by: now - (sizes.get(each)?.[side] ?? 0) }
    }
    const arrived = (boundaries ?? []).map((boundary) => {
      const nodes = contentOf(boundary)
      return { boundary, nodes, size: sizeOf(nodes) }
    })
    const recorded = ({ boundary, nodes, size }: (typeof arrived)[0]) => {
      const { fallback, element: named, stack } = boundary
      const from = Math.round(fallback.size[side])
      return {
        element: named,
        stack,
        fallback: from > 0 ? fallback.name : undefined,
        content: describe(nodes) ?? 'nothing',
        side,
        from: from > 0 ? from : null,
        to: Math.round(size[side]),
      }
    }
    const differs = ({ boundary, size }: (typeof arrived)[0]) =>
      Math.abs(size[side] - boundary.fallback.size[side]) >= 1
    for (
      let each: Element | null = element;
      each && each !== document.body;
      each = each.parentElement
    ) {
      const parent: Element | null = each.parentElement
      const before: Element[] = []
      const after: Element[] = []
      for (const sibling of Array.from(parent?.children ?? [])) {
        if (sibling === each) continue
        const list =
          sibling.compareDocumentPosition(each) &
          Node.DOCUMENT_POSITION_FOLLOWING
            ? before
            : after
        list.push(sibling)
      }
      const changed = before.filter(
        (sibling) => Math.abs(change(sibling).by) >= 1
      )
      // In a sibling, or rendering it.
      const among = (siblings: Element[]) =>
        arrived.filter(
          ({ boundary, nodes }) =>
            !isIn(element, nodes) &&
            siblings.some(
              (sibling) =>
                sibling.contains(boundary.parent) || isIn(sibling, nodes)
            )
        )
      const earlier = among(changed)
      const accounts = earlier.filter(differs)
      if (accounts.length > 0) return accounts.map(recorded)
      // A boundary that has no element of its own now, or only another margin.
      const direct = arrived.filter(
        ({ boundary, nodes }) =>
          boundary.parent === parent && !isIn(element, nodes)
      )
      if (direct.some(differs)) return direct.filter(differs).map(recorded)
      if (earlier.length > 0) return earlier.map(recorded)
      if (changed.length > 0) {
        let cause = changed[changed.length - 1]
        while (sizes.has(cause)) {
          const inner = [...cause.children].find(
            (child) => Math.abs(change(child).by) >= Math.abs(by)
          )
          if (!inner) break
          cause = inner
        }
        const from = Math.round(sizes.get(cause)?.[side] ?? 0)
        return [
          {
            element: name(cause),
            stack: framesOf(fiberOf(cause)?._debugStack?.stack).slice(0, 3),
            side,
            from: from > 0 ? from : null,
            to: Math.round(change(cause).now),
          },
        ]
      }
      const beside = among(after).filter(differs)
      if (beside.length > 0) return beside.map(recorded)
    }
    return []
  }

  new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as Entry[]) {
      for (const { node, previousRect, currentRect } of entry.sources) {
        const element = node instanceof Element ? node : node?.parentElement
        // The dev tools live in a shadow root of their own.
        if (!element || element.getRootNode() !== document) continue
        if (element.closest('nextjs-portal')) continue
        // The browser gives an empty rectangle for where it is not in view.
        const from = previousRect.width > 0 ? previousRect : sizes.get(element)
        const to =
          currentRect.width > 0 ? currentRect : element.getBoundingClientRect()
        if (!from) continue
        const down = Math.round(to.y - from.y)
        const right = Math.round(to.x - from.x)
        if (down === 0 && right === 0) continue
        const found = moved.get(element)
        const at = {
          down: (found?.down ?? 0) + down,
          right: (found?.right ?? 0) + right,
        }
        const far = furthest.get(element) ?? { down: 0, right: 0 }
        if (
          Math.abs(at.down) + Math.abs(at.right) >
          Math.abs(far.down) + Math.abs(far.right)
        )
          furthest.set(element, at)
        moved.set(element, {
          element: name(element),
          top: to.y,
          ...at,
          // What was held back comes in more than one step. What accounts for
          // the movement is known when all of it is there.
          causes: boundaries
            ? (found?.causes ?? [])
            : causesOf(element, down || right, down === 0 ? 'width' : 'height'),
        })
      }
    }
    if (!boundaries) remember()
  }).observe({ type: 'layout-shift', buffered: true })
  new PerformanceObserver(() => {
    if (!boundaries) remember()
  }).observe({ type: 'paint', buffered: true })
  /** Whether anything of the page is on screen: text, or a skeleton. */
  function shows() {
    if (!document.body) return false
    if (document.body.innerText.trim() !== '') return true
    return [...document.body.querySelectorAll('*')].some((each) => {
      const { width, height } = each.getBoundingClientRect()
      if (width === 0 || height === 0) return false
      if (/^(img|svg|canvas|video|input|progress)$/i.test(each.tagName))
        return true
      const style = getComputedStyle(each)
      return (
        style.backgroundImage !== 'none' ||
        !/^(transparent|rgba\(.*, 0\))$/.test(style.backgroundColor) ||
        parseFloat(style.borderTopWidth) > 0
      )
    })
  }

  /**
   * Whether the App Router rendered the page and no layout or page of it
   * exports `instant = false`.
   */
  function expectsShell() {
    const tree = history.state?.__PRIVATE_NEXTJS_INTERNALS_TREE?.tree
    // `PrefetchHint.SubtreeHasInstantFalse`: this segment or one below it.
    return Array.isArray(tree) && ((tree[4] ?? 0) & 0b10000000000000) === 0
  }

  Object.assign(window, {
    __nextCheckLayout: {
      hold,
      shows,
      expectsShell,
      waiting,
      moved: () => {
        const native = shiftsSeen()
        return [
          ...native.map(({ node: _, ...each }) => each),
          ...swapped(native),
        ]
      },
    },
  })

  function shiftsSeen() {
    return (
      [...moved]
        // What moves away and comes back moves twice for a visitor.
        .map(([element, found]): [Element, Found] =>
          found.down === 0 && found.right === 0
            ? [element, { ...found, ...furthest.get(element), back: true }]
            : [element, found]
        )
        .map(([element, found]) => ({
          ...found,
          node: element,
          causes:
            found.causes.length === 0 && element.isConnected
              ? causesOf(
                  element,
                  found.down || found.right,
                  found.down === 0 ? 'width' : 'height'
                )
              : found.causes,
        }))
    )
  }
}
