import type { Browser } from './next-check-browser'

export type Moved = {
  /** The width of the window it moved in. */
  width: number
  /** The first few elements that moved, topmost first. */
  elements: string[]
  /** How far, in pixels. Negative is up or left. */
  down: number
  right: number
  /** What pushed them, when one element accounts for it. */
  cause?: {
    element: string
    /** `null`: it was not there before. */
    from: number | null
    to: number
  }
}

type Shift = Omit<Moved, 'elements' | 'width'> & {
  element: string
  top: number
}

/** A phone and a laptop: what lines up in one often does not in the other. */
export const LAYOUT_WIDTHS = [390, 1280]

/**
 * Loads a page and reports what moved after it was first shown.
 *
 * On a dev server with fast data the content often arrives before the first
 * paint, so a plain load shows no movement that a visitor would see. With
 * Cache Components the load is held at what is prerendered, and then released.
 */
export async function checkLayout(
  browser: Browser,
  url: URL,
  width: number,
  hold: boolean
): Promise<Moved[]> {
  const page = await browser.openPage({
    width,
    height: width < 768 ? 844 : 800,
  })
  try {
    await page.addScript(`(${trackMovement})()`)
    if (hold) await page.hold(url.hostname)
    await page.navigate(url)
    await page.settled()
    if (hold) {
      await page.evaluate('window.__nextCheckLayout.remember()')
      await page.release()
      await page.settled()
    }
    return group(
      await page.evaluate<Shift[]>('window.__nextCheckLayout.shifts'),
      width
    )
  } finally {
    await page.dispose()
  }
}

/** One entry for everything that one change moved. */
function group(shifts: Shift[], width: number): Moved[] {
  const groups = new Map<string, Shift[]>()
  for (const shift of shifts) {
    const key = shift.cause?.element ?? `${shift.down},${shift.right}`
    groups.set(key, [...(groups.get(key) ?? []), shift])
  }
  return [...groups.values()].map((moved) => {
    moved.sort((a, b) => a.top - b.top)
    const { down, right, cause } = moved.reduce((most, shift) =>
      Math.abs(shift.down) + Math.abs(shift.right) >
      Math.abs(most.down) + Math.abs(most.right)
        ? shift
        : most
    )
    return {
      width,
      elements: [...new Set(moved.map((shift) => shift.element))].slice(0, 3),
      down,
      right,
      ...(cause && { cause }),
    }
  })
}

const px = (value: number, positive: string, negative: string) =>
  value === 0
    ? undefined
    : `${Math.abs(value)} px ${value > 0 ? positive : negative}`

/** A line for each change, with the widths it was seen at. */
export function describeMoved(moved: Moved[]): string[] {
  const lines = new Map<string, number[]>()
  for (const { width, elements, down, right, cause } of moved) {
    const distance = [px(down, 'down', 'up'), px(right, 'right', 'left')]
      .filter(Boolean)
      .join(' and ')
    const why = !cause
      ? ''
      : cause.from === null
        ? `: ${cause.element} came in at ${cause.to} px with no space kept for it`
        : `: ${cause.element} took ${cause.to} px where ${cause.from} px was kept for it`
    const line = `${elements.join(', ')} moved ${distance}${why}`
    lines.set(line, [...(lines.get(line) ?? []), width])
  }
  return [...lines].map(
    ([line, widths]) => `At ${widths.join(' and ')} px wide, ${line}`
  )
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
  const shifts: unknown[] = []
  let sizes = new WeakMap<Element, { width: number; height: number }>()

  // The sizes everything has now, to tell afterwards what changed.
  function remember() {
    sizes = new WeakMap()
    for (const element of document.querySelectorAll('body *')) {
      const { width, height } = element.getBoundingClientRect()
      sizes.set(element, { width, height })
    }
  }

  function name(element: Element) {
    const text = (
      element.getAttribute('aria-label') ??
      (element as HTMLElement).innerText ??
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
    // The component that rendered it, which React keeps in development.
    const fiber = (element as unknown as Record<string, any>)[
      Object.keys(element).find((key) => key.startsWith('__reactFiber$')) ?? ''
    ]
    const owner = fiber?._debugOwner
    const component =
      owner?.name ?? owner?.type?.displayName ?? owner?.type?.name
    return (
      `<${element.localName}${element.id && `#${element.id}`}>` +
      (text && ` "${text.length > 30 ? text.slice(0, 29) + '…' : text}"`) +
      (component ? ` in ${component}` : '')
    )
  }

  // What is new or has another size among the elements laid out before
  // `moved`, going outwards. Then, inside that, the part that accounts for it.
  function causeOf(moved: Element, distance: number, side: 'width' | 'height') {
    const change = (element: Element) => {
      const now = element.getBoundingClientRect()[side]
      return { now, by: now - (sizes.get(element)?.[side] ?? 0) }
    }
    for (
      let element: Element | null = moved;
      element && element !== document.body;
      element = element.parentElement
    ) {
      for (
        let before = element.previousElementSibling;
        before;
        before = before.previousElementSibling
      ) {
        if (Math.abs(change(before).by) < 1) continue
        let cause = before
        while (sizes.has(cause)) {
          const inner = [...cause.children].find(
            (child) => Math.abs(change(child).by) >= Math.abs(distance)
          )
          if (!inner) break
          cause = inner
        }
        const to = Math.round(change(cause).now)
        const from = Math.round(sizes.get(cause)?.[side] ?? to - distance)
        return { element: name(cause), from: from > 0 ? from : null, to }
      }
    }
    return undefined
  }

  new PerformanceObserver((list) => {
    for (const entry of list.getEntries() as Entry[]) {
      for (const { node, previousRect, currentRect } of entry.sources) {
        const element = node instanceof Element ? node : node?.parentElement
        // The dev tools live in a shadow root of their own.
        if (!element || element.getRootNode() !== document) continue
        if (element.closest('nextjs-portal')) continue
        const down = Math.round(currentRect.y - previousRect.y)
        const right = Math.round(currentRect.x - previousRect.x)
        if (down === 0 && right === 0) continue
        shifts.push({
          element: name(element),
          top: currentRect.y,
          down,
          right,
          cause: causeOf(
            element,
            down || right,
            down === 0 ? 'width' : 'height'
          ),
        })
      }
    }
    remember()
  }).observe({ type: 'layout-shift', buffered: true })
  new PerformanceObserver(remember).observe({ type: 'paint', buffered: true })
  ;(window as unknown as Record<string, unknown>).__nextCheckLayout = {
    shifts,
    remember,
  }
}
